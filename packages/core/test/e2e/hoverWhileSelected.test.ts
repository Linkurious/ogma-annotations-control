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

  type SelectedType = "text" | "box" | "arrow" | "polygon";

  // A selected annotation of `type` left of the origin and an unselected
  // text right of it; returns their page positions and the text's id.
  function addScene(type: SelectedType) {
    return session.page.evaluate((type) => {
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
        id: other.id,
        selectedId: selected.id
      };
    }, type);
  }

  const hoverState = () =>
    session.page.evaluate(() => ({
      ...(() => {
        const state = (
          editor as unknown as {
            store: {
              getState: () => {
                hoveredFeature: unknown;
                hoveredHandle: number;
              };
            };
          }
        ).store.getState();
        return { hovered: state.hoveredFeature, handle: state.hoveredHandle };
      })(),
      cursor: (ogma.getContainer()!.firstChild as HTMLElement).style.cursor,
      withHoverClass: Array.from(
        document.querySelectorAll(".annotation-hovered"),
        (el) => el.getAttribute("data-annotation")
      )
    }));

  // The shapes layer applies the hover class on its next render.
  const nextFrame = () =>
    session.page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(resolve))
    );

  const TYPES: SelectedType[] = ["text", "box", "arrow", "polygon"];

  for (const type of TYPES) {
    it(`shows the hover state of another annotation while a ${type} is selected`, async () => {
      const point = await addScene(type);

      // Over the selected annotation first (and wait until it has the hover
      // class, so the check below really covers removing it), then onto
      // the other one.
      await session.page.mouse.move(point.selected.x, point.selected.y);
      await session.page.waitForFunction(
        () => document.querySelectorAll(".annotation-hovered").length === 1
      );
      await session.page.mouse.move(point.other.x, point.other.y, {
        steps: 5
      });
      await nextFrame();

      const hover = await hoverState();
      expect(hover.hovered).toBe(point.id);
      expect(hover.cursor).toBe("pointer");
      // Hovered before, so this checks the class isn't left behind.
      expect(hover.withHoverClass).toEqual([String(point.id)]);
    }, 10000);

    it(`clears the hover when the pointer leaves the graph while a ${type} is selected`, async () => {
      const point = await addScene(type);

      await session.page.mouse.move(point.other.x, point.other.y);
      await nextFrame();
      expect((await hoverState()).hovered).toBe(point.id);

      // Straight out of the graph container, below it.
      const below = await session.page.evaluate(() => {
        const rect = ogma.getContainer()!.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.bottom + 20 };
      });
      await session.page.mouse.move(below.x, below.y);
      await nextFrame();

      const hover = await hoverState();
      expect(hover.hovered).toBeNull();
      expect(hover.cursor).toBe("default");
      expect(hover.withHoverClass).toEqual([]);
    }, 10000);
  }

  const storeState = () =>
    session.page.evaluate(() => {
      const state = (
        editor as unknown as {
          store: { getState: () => { isDragging: boolean } };
        }
      ).store.getState();
      return { isDragging: state.isDragging };
    });

  const geometryOf = (id: unknown) =>
    session.page.evaluate((id) => {
      const annotation = editor
        .getAnnotations()
        .features.find((f) => f.id === id)!;
      return JSON.stringify([
        annotation.geometry,
        (annotation.properties as { width?: number }).width,
        (annotation.properties as { height?: number }).height
      ]);
    }, id as string);

  const belowGraph = () =>
    session.page.evaluate(() => {
      const rect = ogma.getContainer()!.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.bottom + 20 };
    });

  for (const type of TYPES) {
    it(`clears the hover when a ${type} drag ends outside the graph`, async () => {
      const point = await addScene(type);
      const below = await belowGraph();
      const before = await geometryOf(point.selectedId);

      // Grab the selected annotation's body, start the drag with a short
      // move that stays on it, then drag it out below the graph.
      await session.page.mouse.move(point.selected.x, point.selected.y);
      await session.page.mouse.down();
      await session.page.mouse.move(point.selected.x + 2, point.selected.y);
      expect((await storeState()).isDragging).toBe(true);
      await session.page.mouse.move(point.selected.x + 2, below.y, {
        steps: 10
      });
      await session.page.mouse.up();
      await nextFrame();
      expect(await geometryOf(point.selectedId)).not.toBe(before);

      const hover = await hoverState();
      expect(hover.hovered).toBeNull();
      expect(hover.handle).toBe(-1);
      expect(hover.cursor).toBe("default");
    }, 10000);
  }

  it("clears the hovered handle when a resize ends outside the graph", async () => {
    const { corner, id } = await session.page.evaluate(() => {
      const text = createText(-60, -40, 120, 80, "resize");
      editor.add(text);
      editor.select(text.id);
      return { corner: screenToPage({ x: 60, y: 40 }), id: text.id };
    });
    const below = await belowGraph();
    const before = await geometryOf(id);

    // Start the resize with a short move inside the corner's hit area.
    await session.page.mouse.move(corner.x, corner.y);
    await session.page.mouse.down();
    await session.page.mouse.move(corner.x + 2, corner.y + 2);
    expect((await storeState()).isDragging).toBe(true);
    await session.page.mouse.move(corner.x + 2, below.y, { steps: 10 });
    await session.page.mouse.up();
    await nextFrame();
    expect(await geometryOf(id)).not.toBe(before);

    const hover = await hoverState();
    expect(hover.handle).toBe(-1);
    expect(hover.cursor).toBe("default");
  }, 10000);

  it("doesn't start a drag after a press released outside the graph", async () => {
    const point = await addScene("box");
    const { empty, below, corner } = await session.page.evaluate(() => {
      const rect = ogma.getContainer()!.getBoundingClientRect();
      return {
        empty: screenToPage({ x: 0, y: 150 }),
        below: { x: rect.left + rect.width / 2, y: rect.bottom + 20 },
        // The selected box's top-left corner: a resize handle.
        corner: screenToPage({ x: -220, y: -40 })
      };
    });
    const before = await geometryOf(point.selectedId);

    // A press on the empty graph, released outside it: the graph never
    // sees the release.
    await session.page.mouse.move(empty.x, empty.y);
    await session.page.mouse.down();
    await session.page.mouse.move(below.x, below.y, { steps: 5 });
    await session.page.mouse.up();

    // Then, with no button down, onto the selected box's handle and on.
    await session.page.mouse.move(corner.x, corner.y, { steps: 5 });
    await session.page.mouse.move(corner.x - 30, corner.y - 30, { steps: 5 });

    expect((await storeState()).isDragging).toBe(false);
    expect(await geometryOf(point.selectedId)).toBe(before);
  }, 10000);

  it("ends a drag released over host UI that stops the release", async () => {
    const point = await addScene("box");
    const { below, corner } = await session.page.evaluate(() => {
      const rect = ogma.getContainer()!.getBoundingClientRect();
      // Host UI below the graph that keeps its mouseups to itself.
      const panel = document.createElement("div");
      Object.assign(panel.style, {
        position: "absolute",
        left: `${rect.left}px`,
        top: `${rect.bottom + 5}px`,
        width: `${rect.width}px`,
        height: "40px"
      });
      panel.addEventListener("mouseup", (evt) => evt.stopPropagation());
      document.body.appendChild(panel);
      return {
        below: { x: rect.left + rect.width / 2, y: rect.bottom + 20 },
        corner: screenToPage({ x: -220, y: -40 })
      };
    });

    // Drag the selected box out of the graph and release over the panel.
    await session.page.mouse.move(point.selected.x, point.selected.y);
    await session.page.mouse.down();
    await session.page.mouse.move(point.selected.x + 2, point.selected.y);
    await session.page.mouse.move(below.x, below.y, { steps: 5 });
    await session.page.mouse.up();
    expect((await storeState()).isDragging).toBe(false);
    const dropped = await geometryOf(point.selectedId);

    // Then, with no button down, back over the graph: the box stays.
    await session.page.mouse.move(corner.x, corner.y, { steps: 5 });
    await session.page.mouse.move(corner.x - 30, corner.y - 30, { steps: 5 });

    expect((await storeState()).isDragging).toBe(false);
    expect(await geometryOf(point.selectedId)).toBe(dropped);
  }, 10000);

  it("doesn't hover a selected text that a node is dragged across", async () => {
    const point = await addScene("text");
    const { node, over, past } = await session.page.evaluate(async () => {
      await ogma.addNode({
        id: "dragged",
        attributes: { x: -160, y: 150, radius: 20 }
      });
      await new Promise((resolve) => requestAnimationFrame(resolve));
      return {
        node: screenToPage({ x: -160, y: 150 }),
        over: screenToPage({ x: -160, y: 0 }),
        past: screenToPage({ x: -40, y: 0 })
      };
    });

    // Drag the node across the selected text's body and on past it.
    await session.page.mouse.move(node.x, node.y);
    await session.page.mouse.down();
    await session.page.mouse.move(over.x, over.y, { steps: 10 });
    await session.page.mouse.move(past.x, past.y, { steps: 10 });
    await nextFrame();

    const hover = await hoverState();
    await session.page.mouse.up();
    expect(hover.hovered).not.toBe(point.selectedId);
    expect(hover.withHoverClass).not.toContain(String(point.selectedId));
  }, 10000);

  it("shows a selected text's corner handle while an arrow is selected too", async () => {
    const corner = await session.page.evaluate(() => {
      const text = createText(-220, -40, 120, 80, "selected");
      const arrow = createArrow(100, 0, 200, 0);
      editor.add(text);
      editor.add(arrow);
      // The arrow's handler attaches last, so it sees each move after the
      // text's.
      editor.select([text.id, arrow.id]);
      return screenToPage({ x: -220, y: -40 });
    });

    await session.page.mouse.move(corner.x - 20, corner.y - 20);
    await session.page.mouse.move(corner.x, corner.y, { steps: 5 });

    expect((await hoverState()).handle).not.toBe(-1);
  }, 10000);

  it("ends a drag released over UI in the graph that stops the release", async () => {
    const point = await addScene("box");
    const { inside, corner } = await session.page.evaluate(() => {
      // UI in the graph (like the editor's textarea) that keeps its
      // mouseups to itself.
      const panel = document.createElement("div");
      Object.assign(panel.style, {
        position: "absolute",
        left: "0px",
        bottom: "0px",
        width: "100%",
        height: "60px",
        zIndex: "10"
      });
      panel.addEventListener("mouseup", (evt) => evt.stopPropagation());
      ogma.getContainer()!.appendChild(panel);
      const rect = ogma.getContainer()!.getBoundingClientRect();
      return {
        inside: { x: rect.left + rect.width / 2, y: rect.bottom - 30 },
        corner: screenToPage({ x: -220, y: -40 })
      };
    });

    await session.page.mouse.move(point.selected.x, point.selected.y);
    await session.page.mouse.down();
    await session.page.mouse.move(point.selected.x + 2, point.selected.y);
    await session.page.mouse.move(inside.x, inside.y, { steps: 5 });
    await session.page.mouse.up();
    await session.page.waitForTimeout(50);
    expect((await storeState()).isDragging).toBe(false);
    const dropped = await geometryOf(point.selectedId);

    await session.page.mouse.move(corner.x, corner.y, { steps: 5 });
    expect(await geometryOf(point.selectedId)).toBe(dropped);
  }, 10000);

  it("doesn't grab a selected arrow that a dragged node pulls under the press", async () => {
    const { press, arrowId } = await session.page.evaluate(async () => {
      await ogma.addNodes([
        { id: "a", attributes: { x: -200, y: 0, radius: 20 } },
        { id: "n", attributes: { x: 0, y: 0, radius: 20 } }
      ]);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const arrow = createArrow(-200, 0, 0, 0);
      editor.add(arrow);
      editor.link(arrow.id, ogma.getNode("a")!, "start");
      editor.link(arrow.id, ogma.getNode("n")!, "end");
      // Detachable, or the arrow handler turns the drag down anyway.
      editor.setOptions({ canDetach: () => true });
      editor.select(arrow.id);
      const w = window as unknown as { dragStarts: unknown[] };
      w.dragStarts = [];
      editor.on("dragstart", (evt) => w.dragStarts.push(evt.id));
      // On node n, off the arrow's line.
      return { press: screenToPage({ x: 0, y: 8 }), arrowId: arrow.id };
    });

    // Drag n so the arrow, following it, runs through the press point (n
    // lags the pointer a little: it ends near (180, 14), and the arrow from
    // (-200, 0) crosses x = 0 near y = 7), then on.
    await session.page.mouse.move(press.x, press.y);
    await session.page.mouse.down();
    await session.page.mouse.move(press.x + 200, press.y + 15, { steps: 20 });
    await session.page.mouse.move(press.x + 220, press.y + 15, { steps: 5 });
    await session.page.mouse.up();

    const link = await session.page.evaluate((id) => {
      const arrow = editor.getAnnotation(id) as unknown as {
        properties: {
          link?: { start?: { id: unknown }; end?: { id: unknown } };
        };
      };
      return {
        start: arrow.properties.link?.start?.id ?? null,
        end: arrow.properties.link?.end?.id ?? null
      };
    }, arrowId);
    // Only the node was dragged. (At drag end, a moved arrow's ends would
    // snap back onto the nodes, so its links alone don't tell.)
    expect(
      await session.page.evaluate(
        () => (window as unknown as { dragStarts: unknown[] }).dragStarts
      )
    ).toEqual([]);
    expect(link).toEqual({ start: "a", end: "n" });
  }, 10000);

  it("doesn't resize from a press on the library's UI over a handle", async () => {
    const point = await addScene("box");
    const corner = await session.page.evaluate(() => {
      const corner = screenToPage({ x: -220, y: -40 });
      const rect = ogma.getContainer()!.getBoundingClientRect();
      // A toolbar over the box's corner, marked like the library's own.
      const toolbar = document.createElement("div");
      toolbar.setAttribute("data-ogma-annotations-ui", "");
      Object.assign(toolbar.style, {
        position: "absolute",
        left: `${corner.x - rect.left - 20}px`,
        top: `${corner.y - rect.top - 20}px`,
        width: "40px",
        height: "40px",
        zIndex: "10"
      });
      ["click", "mousedown", "mousemove"].forEach((evt) =>
        toolbar.addEventListener(evt, (e) => e.stopPropagation())
      );
      ogma.getContainer()!.appendChild(toolbar);
      return corner;
    });
    const before = await geometryOf(point.selectedId);

    // Press the toolbar, slide off it onto the graph.
    await session.page.mouse.move(corner.x, corner.y);
    await session.page.mouse.down();
    await session.page.mouse.move(corner.x - 40, corner.y - 40, { steps: 5 });
    await session.page.mouse.move(corner.x - 60, corner.y - 60, { steps: 5 });
    await session.page.mouse.up();

    expect(await geometryOf(point.selectedId)).toBe(before);
  }, 10000);

  it("keeps hover working after a drag is cut short by a selection change", async () => {
    const point = await addScene("box");
    await session.page.evaluate(() => {
      const w = window as unknown as { dragEnds: unknown[] };
      w.dragEnds = [];
      editor.on("dragend", (evt) => w.dragEnds.push(evt.id));
    });
    const before = await geometryOf(point.selectedId);
    await session.page.mouse.move(point.selected.x, point.selected.y);
    await session.page.mouse.down();
    await session.page.mouse.move(point.selected.x + 5, point.selected.y, {
      steps: 2
    });
    // Code changes the selection mid-drag.
    await session.page.evaluate(() => editor.unselect());
    await session.page.mouse.up();
    expect((await storeState()).isDragging).toBe(false);
    // Cancelled, not finished: no dragend, and the box is where it was.
    expect(
      await session.page.evaluate(
        () => (window as unknown as { dragEnds: unknown[] }).dragEnds
      )
    ).toEqual([]);
    expect(await geometryOf(point.selectedId)).toBe(before);

    await session.page.mouse.move(point.other.x, point.other.y, { steps: 5 });
    await nextFrame();
    expect((await hoverState()).hovered).toBe(point.id);
  }, 10000);

  it("doesn't resize a box from a handle the view has panned away from", async () => {
    const point = await addScene("box");
    const corner = await session.page.evaluate(() =>
      screenToPage({ x: -220, y: -40 })
    );
    const before = await geometryOf(point.selectedId);

    // Over the selected box's resize corner, then the view moves under the
    // still pointer: the corner is no longer there.
    await session.page.mouse.move(corner.x, corner.y);
    await session.page.evaluate(() => ogma.view.setCenter({ x: -100, y: 0 }));
    await session.page.mouse.down();
    await session.page.mouse.move(corner.x - 20, corner.y - 20);
    await session.page.mouse.move(corner.x - 40, corner.y - 40);
    await session.page.mouse.up();

    expect(await geometryOf(point.selectedId)).toBe(before);
  }, 10000);

  it("doesn't drag a text when selecting its content runs out of the editor", async () => {
    const point = await addScene("text");
    // Already selected: a click starts editing.
    await session.page.mouse.click(point.selected.x, point.selected.y);
    await session.page.waitForSelector("textarea");
    const before = await geometryOf(point.selectedId);

    // Select text by dragging from inside the textarea out past the
    // annotation, then release.
    await session.page.mouse.move(point.selected.x, point.selected.y);
    await session.page.mouse.down();
    await session.page.mouse.move(point.selected.x + 10, point.selected.y);
    await session.page.mouse.move(point.selected.x + 150, point.selected.y, {
      steps: 5
    });
    await session.page.mouse.up();

    expect((await storeState()).isDragging).toBe(false);
    expect(await geometryOf(point.selectedId)).toBe(before);
  }, 10000);

  it("keeps editing a text when selecting its content runs out of the annotation", async () => {
    const point = await addScene("text");
    // Already selected: a click starts editing.
    await session.page.mouse.click(point.selected.x, point.selected.y);
    await session.page.waitForSelector("textarea");

    // Select text by dragging from inside the textarea out past the
    // annotation, then release: the click lands on a common ancestor,
    // outside the annotation, but isn't a click outside.
    await session.page.mouse.move(point.selected.x, point.selected.y);
    await session.page.mouse.down();
    await session.page.mouse.move(point.selected.x + 10, point.selected.y);
    await session.page.mouse.move(point.selected.x + 150, point.selected.y, {
      steps: 5
    });
    await session.page.mouse.up();
    await nextFrame();

    expect(await session.page.$("textarea")).not.toBeNull();

    // A real click outside still closes the editor.
    await session.page.mouse.click(point.selected.x, point.selected.y + 150);
    await nextFrame();
    expect(await session.page.$("textarea")).toBeNull();
  }, 10000);

  it("doesn't hover a selected annotation's clipped part with a button held outside the graph", async () => {
    // A selected text running past the graph's bottom edge.
    const { empty, clipped, id } = await session.page.evaluate(() => {
      const rect = ogma.getContainer()!.getBoundingClientRect();
      const bottom = ogma.view.screenToGraphCoordinates({
        x: rect.width / 2,
        y: rect.height
      });
      const text = createText(bottom.x - 60, bottom.y - 40, 120, 80, "edge");
      editor.add(text);
      editor.select(text.id);
      // Or the press on blank canvas pans the text away.
      ogma.setOptions({ interactions: { pan: { enabled: false } } });
      return {
        empty: { x: rect.left + 40, y: rect.bottom - 40 },
        clipped: { x: rect.left + rect.width / 2, y: rect.bottom + 20 },
        id: text.id
      };
    });

    // Press on blank canvas, then move out of the graph over where the
    // text's clipped part would be.
    await session.page.mouse.move(empty.x, empty.y);
    await session.page.mouse.down();
    await session.page.mouse.move(clipped.x, clipped.y, { steps: 10 });
    await session.page.mouse.move(clipped.x + 10, clipped.y, { steps: 2 });
    await nextFrame();

    const hover = await hoverState();
    expect(hover.hovered).toBeNull();
    expect(hover.withHoverClass).not.toContain(String(id));
    await session.page.mouse.up();
  }, 10000);

  it("drags one annotation when a press is on handles of two selected ones", async () => {
    // A selected box whose top-left corner is under a selected arrow's tip.
    const { press, boxId, arrowId } = await session.page.evaluate(() => {
      const box = createBox(-100, -40, 120, 80);
      const arrow = createArrow(-200, -100, -100, -40);
      editor.add(box);
      editor.add(arrow);
      editor.select([box.id, arrow.id]);
      const w = window as unknown as { dragStarts: unknown[] };
      w.dragStarts = [];
      editor.on("dragstart", (evt) => w.dragStarts.push(evt.id));
      return {
        press: screenToPage({ x: -100, y: -40 }),
        boxId: box.id,
        arrowId: arrow.id
      };
    });
    const before = {
      box: await geometryOf(boxId),
      arrow: await geometryOf(arrowId)
    };

    // The first move already leaves both handles.
    await session.page.mouse.move(press.x, press.y);
    await session.page.mouse.down();
    await session.page.mouse.move(press.x - 20, press.y - 20);
    await session.page.mouse.move(press.x - 40, press.y - 40);
    await session.page.mouse.up();

    const moved = [
      (await geometryOf(boxId)) !== before.box,
      (await geometryOf(arrowId)) !== before.arrow
    ];
    expect(moved.filter(Boolean)).toHaveLength(1);
    // And only that one was told it's being dragged.
    expect(
      await session.page.evaluate(
        () => (window as unknown as { dragStarts: unknown[] }).dragStarts
      )
    ).toHaveLength(1);
  }, 10000);

  it("keeps editing when selecting text past the editor with a box also selected", async () => {
    const point = await addScene("text");
    await session.page.mouse.click(point.selected.x, point.selected.y);
    await session.page.waitForSelector("textarea");
    // A box selected too, far from where the gesture ends: its own text
    // handler sees the same click.
    const blank = await session.page.evaluate(() => {
      const selected = editor.getSelectedAnnotations().features[0];
      const box = createBox(-220, 150, 60, 40);
      editor.add(box);
      editor.select([selected.id, box.id]);
      return screenToPage({ x: -60, y: 100 });
    });
    expect(await session.page.locator("textarea").count()).toBe(1);

    await session.page.mouse.move(point.selected.x, point.selected.y);
    await session.page.mouse.down();
    await session.page.mouse.move(point.selected.x + 10, point.selected.y);
    await session.page.mouse.move(blank.x, blank.y, { steps: 5 });
    await session.page.mouse.up();

    expect(await session.page.locator("textarea").count()).toBe(1);
  }, 10000);

  it("moves a text with the pointer from the press, even after a quick first move", async () => {
    const point = await addScene("text");
    const center = () =>
      session.page.evaluate((id) => {
        const text = editor.getAnnotation(id)! as unknown as {
          geometry: { coordinates: number[] };
        };
        const [x, y] = text.geometry.coordinates;
        return { x, y };
      }, point.selectedId);
    const before = await center();

    // One 30px jump before the first move event, then 10px more.
    await session.page.mouse.move(point.selected.x, point.selected.y);
    await session.page.mouse.down();
    await session.page.mouse.move(point.selected.x + 30, point.selected.y);
    await session.page.mouse.move(point.selected.x + 40, point.selected.y);
    await session.page.mouse.up();

    // At zoom 1: graph units are pixels.
    const after = await center();
    expect(after.x - before.x).toBeCloseTo(40, 0);
    expect(after.y - before.y).toBeCloseTo(0, 0);
  }, 10000);

  it("drags one annotation when a press is on a selected polygon's vertex under a selected text", async () => {
    const { press, ids } = await session.page.evaluate(() => {
      const polygon = createPolygon([
        [
          [-100, -40],
          [20, -40],
          [20, 40],
          [-100, 40],
          [-100, -40]
        ]
      ]);
      // Over the polygon's top-left vertex.
      const text = createText(-130, -70, 60, 60, "over");
      editor.add(polygon);
      editor.add(text);
      editor.select([polygon.id, text.id]);
      const w = window as unknown as { dragStarts: unknown[] };
      w.dragStarts = [];
      editor.on("dragstart", (evt) => w.dragStarts.push(evt.id));
      return {
        press: screenToPage({ x: -100, y: -40 }),
        ids: [polygon.id, text.id]
      };
    });

    await session.page.mouse.move(press.x, press.y);
    await session.page.mouse.down();
    await session.page.mouse.move(press.x - 20, press.y - 20);
    await session.page.mouse.move(press.x - 40, press.y - 40);
    await session.page.mouse.up();

    const dragStarts = await session.page.evaluate(
      () => (window as unknown as { dragStarts: unknown[] }).dragStarts
    );
    expect(dragStarts).toHaveLength(1);
    expect(ids).toContain(dragStarts[0]);
  }, 10000);

  it("closes the editor on a keyboard-activated click outside after a click in it", async () => {
    const point = await addScene("text");
    // Already selected: a click starts editing, then a click in the editor.
    await session.page.mouse.click(point.selected.x, point.selected.y);
    await session.page.waitForSelector("textarea");
    await session.page.mouse.click(point.selected.x, point.selected.y);

    // A button outside the graph, activated from the keyboard: no press.
    await session.page.evaluate(() => {
      const button = document.createElement("button");
      button.id = "outside";
      button.textContent = "outside";
      document.body.appendChild(button);
      button.focus();
    });
    await session.page.keyboard.press("Enter");

    expect(await session.page.locator("textarea").count()).toBe(0);
  }, 10000);

  it("starts a drag whose first move already leaves the graph", async () => {
    // A selected text running past the graph's bottom edge, grabbed just
    // inside the edge and moved straight out: the first move (outside)
    // starts the drag, the next one moves the text.
    const { press, release, id, before } = await session.page.evaluate(() => {
      const rect = ogma.getContainer()!.getBoundingClientRect();
      const bottom = ogma.view.screenToGraphCoordinates({
        x: rect.width / 2,
        y: rect.height
      });
      const text = createText(bottom.x - 60, bottom.y - 40, 120, 80, "edge");
      editor.add(text);
      editor.select(text.id);
      return {
        press: { x: rect.left + rect.width / 2, y: rect.bottom - 10 },
        release: { x: rect.left + rect.width / 2, y: rect.bottom + 20 },
        id: text.id,
        before: (text.geometry as { coordinates: number[] }).coordinates[1]
      };
    });

    await session.page.mouse.move(press.x, press.y);
    await session.page.mouse.down();
    await session.page.mouse.move(release.x, release.y - 10);
    await session.page.mouse.move(release.x, release.y);
    await session.page.mouse.up();

    const after = await session.page.evaluate(
      (id) =>
        (editor.getAnnotation(id)!.geometry as { coordinates: number[] })
          .coordinates[1],
      id
    );
    // (The drag starts on the first move, so it follows from there.)
    expect(after).toBeGreaterThan(before);
  }, 10000);

  it("detects handles when the graph is inside a shadow root", async () => {
    const corner = await session.page.evaluate(async () => {
      // Move the graph's container into a shadow root, where window
      // listeners only see the shadow host as the event target.
      const container = ogma.getContainer()!;
      // The page's stylesheet doesn't reach into the shadow root: keep the
      // container's size and position inline.
      const style = getComputedStyle(container);
      for (const prop of ["position", "left", "top", "width", "height"]) {
        container.style.setProperty(prop, style.getPropertyValue(prop));
      }
      const host = document.createElement("div");
      container.parentElement!.insertBefore(host, container);
      host.attachShadow({ mode: "open" }).appendChild(container);
      await ogma.view.setCenter({ x: 0, y: 0 });

      const text = createText(-60, -40, 120, 80, "shadow");
      editor.add(text);
      editor.select(text.id);
      // screenToPage looks the container up by id, which a shadow root hides.
      const rect = container.getBoundingClientRect();
      const screen = ogma.view.graphToScreenCoordinates({ x: 60, y: 40 });
      return { x: rect.left + screen.x, y: rect.top + screen.y };
    });

    await session.page.mouse.move(corner.x - 40, corner.y - 40);
    await session.page.mouse.move(corner.x, corner.y, { steps: 5 });

    // 2 = the bottom-right corner handle.
    expect((await hoverState()).handle).toBe(2);
  }, 10000);

  it("doesn't hover the selected annotation from outside the graph", async () => {
    // A selected text running past the graph's bottom edge.
    const { inside, outside } = await session.page.evaluate(() => {
      const rect = ogma.getContainer()!.getBoundingClientRect();
      const bottom = ogma.view.screenToGraphCoordinates({
        x: rect.width / 2,
        y: rect.height
      });
      const text = createText(bottom.x - 60, bottom.y - 40, 120, 80, "cut");
      editor.add(text);
      editor.select(text.id);
      return {
        inside: { x: rect.left + rect.width / 2, y: rect.bottom - 10 },
        outside: { x: rect.left + rect.width / 2, y: rect.bottom + 10 }
      };
    });

    await session.page.mouse.move(inside.x, inside.y);
    await session.page.mouse.move(outside.x, outside.y, { steps: 3 });
    await nextFrame();

    expect((await hoverState()).hovered).toBeNull();
  }, 10000);

  it("marks an annotation selected by an id of another type", async () => {
    const id = await session.page.evaluate(() => {
      const text = createText(-60, -40, 120, 80, "numeric id");
      (text as { id: number | string }).id = 5;
      editor.add(text);
      editor.select("5");
      return text.id;
    });
    await nextFrame();

    const selected = await session.page.evaluate(() =>
      Array.from(document.querySelectorAll(".annotation-selected"), (el) =>
        el.getAttribute("data-annotation")
      )
    );
    expect(selected).toEqual([String(id)]);
  }, 10000);

  it("removes the selected class after the shapes layer is rebuilt", async () => {
    const id = await session.page.evaluate(() => {
      const text = createText(-60, -40, 120, 80, "rebuilt");
      editor.add(text);
      editor.select(text.id);
      return text.id;
    });
    await nextFrame();

    // Drop the layer's root group, as when its SVG is replaced: the next
    // render rebuilds the roots and moves the cached elements into them.
    await session.page.evaluate((id) => {
      const element = document.querySelector(`[data-annotation="${id}"]`)!;
      const svg = element.closest("svg")!;
      let root: Element = element;
      while (root.parentElement !== (svg as Element)) {
        root = root.parentElement!;
      }
      root.remove();
      editor.unselect();
    }, id);
    await nextFrame();
    await nextFrame();

    const state = await session.page.evaluate(
      (id) => ({
        rendered: !!document.querySelector(`[data-annotation="${id}"]`),
        selected: document.querySelectorAll(".annotation-selected").length
      }),
      id
    );
    expect(state).toEqual({ rendered: true, selected: 0 });
  }, 10000);
});
