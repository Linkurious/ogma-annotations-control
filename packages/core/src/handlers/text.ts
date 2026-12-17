import { Ogma, type Point } from "@linkurious/ogma";
import { Handler } from "./base";
import { handleDrag } from "./dragging";
import { Links } from "./links";
import { TextArea } from "./textArea";
import {
  COMMENT_MODE_COLLAPSED,
  COMMENT_MODE_EXPANDED,
  EVT_DRAG,
  cursors,
  handleDetectionThreshold,
  handleRadius
} from "../constants";
import { isTextTruncated } from "../renderer/shapes/text";
import { InteractionController } from "../interaction";
import { Store } from "../store";
import {
  Box,
  ClientMouseEvent,
  Cursor,
  Id,
  Text,
  isBox,
  Comment,
  isComment,
  isText
} from "../types";
import {
  containerToClientPosition,
  getBoxCenter,
  getBoxSize,
  getBrowserWindow,
  MIN_FONT_SCALE,
  MAX_FONT_SCALE
} from "../utils/utils";
import { isAnnotationLinkTarget } from "../utils/rendering";
import { dot } from "../utils/vec";

// Constants for edge detection
const AXIS_X = { x: 1, y: 0 } as const;
const AXIS_Y = { x: 0, y: 1 } as const;

enum HandleType {
  EDGE = "edge",
  CORNER = "corner",
  BODY = "body"
}

enum EdgeType {
  TOP = "top",
  RIGHT = "right",
  BOTTOM = "bottom",
  LEFT = "left"
}

// Edge template definitions: [edge, axis, norm, xStart, yStart, xEnd, yEnd]
const EDGE_TEMPLATES = [
  [EdgeType.TOP, AXIS_Y, -0.5, -0.5, 0.5, -0.5],
  [EdgeType.RIGHT, AXIS_X, 0.5, -0.5, 0.5, 0.5],
  [EdgeType.BOTTOM, AXIS_Y, -0.5, 0.5, 0.5, 0.5],
  [EdgeType.LEFT, AXIS_X, -0.5, -0.5, -0.5, 0.5]
] as const;

const points = {
  top: [0, 1],
  right: [1, 2],
  bottom: [2, 3],
  left: [3, 0]
};

// Corner handle positions (clockwise from top-left): [x, y] multipliers
// Handle Index Mapping:
// Corner handles (0-3):
// ┌─0─┬─1─┐  0: top-left
// │   │   │  1: top-right
// ├─3─┼─2─┤  2: bottom-right
// │   │   │  3: bottom-left
// └───┴───┘
//
// Edge handles (4-7):
// ┌─4─┬─5─┐  4: top edge
// │   │   │  5: right edge
// ├─7─┼─6─┤  6: bottom edge
// │   │   │  7: left edge
// └───┴───┘
//
// Body (8):
// ┌─────┐  8: body
// │     │
// │     │
// └─────┘
const CORNER_HANDLES = [
  [-0.5, -0.5], // top-left (index 0)
  [0.5, -0.5], // top-right (index 1)
  [0.5, 0.5], // bottom-right (index 2)
  [-0.5, 0.5] // bottom-left (index 3)
] as const;

type Handle = {
  type: HandleType;
  edge?: EdgeType;
  corner: number; // 0=top-left, 1=top-right, 2=bottom-right, 3=bottom-left
};

const cornerCursors: Cursor[] = [
  cursors.nwResize, // top-left (0)
  cursors.neResize, // top-right (1)
  cursors.seResize, // bottom-right (2)
  cursors.swResize // bottom-left (3)
];

/** Fallback size applied by applyDefaultSizeIfEmpty() when startDrawing()
 * wasn't given a custom one - matches createBox/createText's own defaults. */
const DEFAULT_EMPTY_CLICK_WIDTH = 100;
const DEFAULT_EMPTY_CLICK_HEIGHT = 50;

export class TextHandler extends Handler<Text | Comment, Handle> {
  private links: Links;
  private textEditor: TextArea | null = null;
  private justActivated: boolean = false;
  // Set by startDrawing() when the caller wants a size other than the
  // built-in DEFAULT_EMPTY_CLICK_WIDTH/HEIGHT applied on a no-drag click -
  // see applyDefaultSizeIfEmpty().
  private pendingDefaultSize: { width: number; height: number } | null = null;
  // Set by startDrawing() when the caller wants edit mode entered right
  // after the *initial placement* drag completes too, not just a no-drag
  // click - see onDragEnd's commitChange() branch.
  private autoEditAfterDrag = false;
  /**
   * Whether the latest press started inside the editor's textarea. A drag
   * selecting its text that's released outside the annotation still makes
   * the browser fire `click` (on the common ancestor of the press and
   * release targets), and that mustn't count as a click outside.
   */
  private pressStartedInEditor = false;

  constructor(
    ogma: Ogma,
    store: Store,
    links: Links,
    private interaction: InteractionController
  ) {
    super(ogma, store);
    this.links = links;
  }

  detectHandle(evt: MouseEvent, zoom: number) {
    const annotation = this.getAnnotation()!;
    const { x, y } = this.clientToCanvas(evt);
    let { width, height } = getBoxSize(annotation);
    const margin = handleDetectionThreshold / zoom;

    const origin = getBoxCenter(annotation);
    const state = this.store.getState();
    let { revSin: sin, revCos: cos } = state;

    // Box and Comment annotations don't rotate with the view
    if (isBox(annotation) || isComment(annotation)) {
      sin = 0;
      cos = 1;
    }

    this.hoveredHandle = undefined;

    const handleSize = handleRadius * (1 / zoom);

    const dmx = x - origin.x;
    const dmy = y - origin.y;

    const mx = dmx * cos - dmy * sin;
    const my = dmx * sin + dmy * cos;

    // Check if this is a fixed-size text box or a comment
    const isFixedSize =
      annotation.properties.style?.fixedSize === true || isComment(annotation);

    if (isFixedSize) {
      width /= zoom;
      height /= zoom;
    }

    // Skip resize handles for fixed-size text boxes and comments
    if (!isFixedSize) {
      // Check corner handles first (higher priority)
      for (let i = 0; i < CORNER_HANDLES.length; i++) {
        const [xOffset, yOffset] = CORNER_HANDLES[i];

        const cx = width * xOffset;
        const cy = height * yOffset;

        if (
          mx >= cx - handleSize - margin &&
          mx <= cx + handleSize + margin &&
          my >= cy - handleSize - margin &&
          my <= cy + handleSize + margin
        ) {
          this.hoveredHandle = {
            type: HandleType.CORNER,
            corner: i
          };
          this.store.setState({
            hoveredHandle: i,
            hoveredFeature: this.annotation
          });
          this.setCursor(this.getCornerCursor(i));
          return; // Exit early if corner handle found
        }
      }

      // Check edge handles if no corner handle was found
      for (const [edge, norm, xStart, yStart, xEnd, yEnd] of EDGE_TEMPLATES) {
        const minX = width * xStart;
        const minY = height * yStart;
        const maxX = width * xEnd;
        const maxY = height * yEnd;

        const dist = dot(norm, { x: mx - minX, y: my - minY });

        if (
          Math.abs(dist) < margin &&
          mx >= minX - margin &&
          mx <= maxX + margin &&
          my >= minY - margin &&
          my <= maxY + margin
        ) {
          this.hoveredHandle = { type: HandleType.EDGE, edge, corner: -1 };
          this.store.setState({
            hoveredHandle: points[edge][0] + 4,
            hoveredFeature: this.annotation
          }); // Offset edge handles
          this.setCursor(this.getEdgeCursor(edge));
          return;
        }
      }
    }

    // detect if we are inside the box (for moving)
    if (
      mx >= -width / 2 - margin &&
      mx <= width / 2 + margin &&
      my >= -height / 2 - margin &&
      my <= height / 2 + margin
    ) {
      this.store.setState({
        hoveredHandle: 8,
        hoveredFeature: this.annotation
      }); // 8 = body
      // Treat body as edge for dragging
      this.hoveredHandle = { type: HandleType.BODY, corner: -1 };
      this.setCursor(cursors.grab);
      return;
    }

    // Not over this annotation: only drop its own handle hover. The
    // hovered annotation and the cursor are InteractionController's (it
    // runs first on every mousemove) - resetting them here would wipe out
    // the hover of whatever other annotation is under the pointer.
    this.store.setState({ hoveredHandle: -1 });
  }

  onDrag(evt: MouseEvent) {
    if (!this.dragStartPoint || !this.hoveredHandle || !this.isActive()) return;
    evt.stopPropagation();
    evt.stopImmediatePropagation();

    const annotation = this.getAnnotation()!;
    const mousePoint = this.clientToCanvas(evt);
    const delta = {
      x: mousePoint.x - this.dragStartPoint.x,
      y: mousePoint.y - this.dragStartPoint.y
    };
    const handle = this.hoveredHandle;
    const original = this.getAnnotation()!;

    // Create updated geometry based on handle type
    let updatedFeature: Text | Comment | null = null;

    if (handle.type === HandleType.CORNER) {
      // Corner handle: resize from the corner
      updatedFeature = this.dragCorner(original, delta, handle.corner);
    } else if (handle.type === HandleType.EDGE && handle.edge) {
      // Edge handle: move the edge
      updatedFeature = this.dragEdge(original, delta, handle);
    } else if (handle.type === HandleType.BODY) {
      // Body drag: use handleDrag to move annotation and update linked arrows
      handleDrag(this.store, this.links, annotation.id, delta);
      if (this.textEditor) this.textEditor.update();
    }

    if (updatedFeature) {
      // Apply live update for corner/edge handles (resize operations)
      this.store.getState().applyLiveUpdate(annotation.id, updatedFeature);
      this.links.updateLinkedArrowsDuringDrag(annotation.id, delta);
      if (this.textEditor) this.textEditor.update();
    }

    this.dispatchEvent(
      new CustomEvent(EVT_DRAG, {
        detail: {
          point: mousePoint,
          annotation: this.annotation,
          handle
        }
      })
    );
  }

  /** Folds this drag tick's incremental size change into style.fontScale,
   * when the annotation opted in via scaleFontOnResize. width/height are
   * the box's size *before* this tick (already computed by the caller via
   * getBoxSize); newWidth/newHeight are its size after. Guards on both
   * being positive so the very first placement drag (0×0 -> dragged size,
   * see startDrawing()) leaves fontScale untouched. */
  private nextStyleWithFontScale(
    original: Text | Comment,
    width: number,
    height: number,
    newWidth: number,
    newHeight: number
  ) {
    const style = original.properties.style;
    if (!style?.scaleFontOnResize) return style;
    const state = this.store.getState();
    if (width <= 0 || height <= 0 || newWidth <= 0 || newHeight <= 0)
      return style;
    const incremental = Math.sqrt((newWidth / width) * (newHeight / height));
    const current = style.fontScale ?? 1;
    // Widening only (side-edge drag): keep the font, just let the text
    // rewrap into the wider box.
    if (newWidth > width && Math.abs(newHeight - height) < 1e-6) return style;
    // Shrinking, rule: text that fit keeps fitting. The font stays put while
    // the text still fits the smaller box, and only shrinks - by just enough
    // - once it would be cut. Text that was already truncated is left alone
    // (it just truncates more), so the font never shrinks "for" a box that
    // was already too small.
    if (incremental < 1) {
      const text = original as Text;
      if (
        isTextTruncated(text, width, height, current, state) ||
        !isTextTruncated(text, newWidth, newHeight, current, state)
      )
        return style;
      // Largest scale in [MIN, current) that fits (bisection; fits is
      // monotonic enough in font size for this).
      let lo = MIN_FONT_SCALE;
      let hi = current;
      for (let i = 0; i < 12; i++) {
        const mid = (lo + hi) / 2;
        if (isTextTruncated(text, newWidth, newHeight, mid, state)) hi = mid;
        else lo = mid;
      }
      return { ...style, fontScale: lo };
    }
    // Growing: while the text is still cut at the current font, hold it and
    // let the text reflow into the extra room. Once it fits, grow the font
    // as far as it still fits (no "…"), up to twice the box's growth rate so
    // it catches up on ticks that were spent revealing text.
    const text = original as Text;
    if (isTextTruncated(text, newWidth, newHeight, current, state))
      return style;
    const target = Math.min(
      MAX_FONT_SCALE,
      current * incremental * incremental
    );
    if (target <= current) return style;
    let fontScale = target;
    if (isTextTruncated(text, newWidth, newHeight, target, state)) {
      let lo = current;
      let hi = target;
      for (let i = 0; i < 12; i++) {
        const mid = (lo + hi) / 2;
        if (isTextTruncated(text, newWidth, newHeight, mid, state)) hi = mid;
        else lo = mid;
      }
      fontScale = lo;
    }
    return { ...style, fontScale };
  }

  private dragCorner(
    original: Text | Comment,
    delta: Point,
    cornerIndex: number
  ): Text | Comment {
    const isTop = cornerIndex === 0 || cornerIndex === 1;
    const isLeft = cornerIndex === 0 || cornerIndex === 3;
    const isRight = cornerIndex === 1 || cornerIndex === 2;
    const isBottom = cornerIndex === 2 || cornerIndex === 3;

    const { width, height } = getBoxSize(original);

    const state = this.store.getState();
    let { revSin: sin, revCos: cos } = state;

    // Box and Comment annotations don't rotate with the view
    if (isBox(original) || isComment(original)) {
      sin = 0;
      cos = 1;
    }

    const localDeltaX = delta.x * cos - delta.y * sin;
    const localDeltaY = delta.x * sin + delta.y * cos;

    let desiredDeltaWidth = 0;
    let desiredDeltaHeight = 0;

    if (isLeft) desiredDeltaWidth = -localDeltaX;
    else if (isRight) desiredDeltaWidth = localDeltaX;

    if (isTop) desiredDeltaHeight = -localDeltaY;
    else if (isBottom) desiredDeltaHeight = localDeltaY;

    const newWidth = Math.max(0, width + desiredDeltaWidth);
    const newHeight = Math.max(0, height + desiredDeltaHeight);

    const center = getBoxCenter(original);

    // update the center in such a way that only the bottom left corner would move
    const newCenterX = center.x + delta.x / 2;
    const newCenterY = center.y + delta.y / 2;

    return {
      ...original,
      properties: {
        ...original.properties,
        width: newWidth,
        height: newHeight,
        style: this.nextStyleWithFontScale(
          original,
          width,
          height,
          newWidth,
          newHeight
        )
      },
      geometry: {
        type: original.geometry.type,
        coordinates: [newCenterX, newCenterY]
      }
    } as Text | Comment;
  }

  private dragEdge(
    original: Text | Comment,
    delta: Point,
    handle: Handle
  ): Text | Comment {
    const { width, height } = getBoxSize(original);
    const center = getBoxCenter(original);

    // Get rotation from store for counter-rotation
    const state = this.store.getState();
    let { revSin: sin, revCos: cos } = state;

    // Box and Comment annotations don't rotate with the view
    if (isBox(original) || isComment(original)) {
      sin = 0;
      cos = 1;
    }

    // Transform delta to box's local (screen-aligned) coordinate system
    const localDeltaX = delta.x * cos - delta.y * sin;
    const localDeltaY = delta.x * sin + delta.y * cos;

    let newWidth = width;
    let newHeight = height;
    let localCenterOffsetX = 0;
    let localCenterOffsetY = 0;

    switch (handle.edge) {
      case EdgeType.TOP:
        newHeight = Math.max(0, height - localDeltaY);
        localCenterOffsetY = localDeltaY / 2;
        break;
      case EdgeType.BOTTOM:
        newHeight = Math.max(0, height + localDeltaY);
        localCenterOffsetY = localDeltaY / 2;
        break;
      case EdgeType.LEFT:
        newWidth = Math.max(0, width - localDeltaX);
        localCenterOffsetX = localDeltaX / 2;
        break;
      case EdgeType.RIGHT:
        newWidth = Math.max(0, width + localDeltaX);
        localCenterOffsetX = localDeltaX / 2;
        break;
    }

    // Transform local center offset back to global coordinates
    const centerOffsetX = localCenterOffsetX * cos + localCenterOffsetY * sin;
    const centerOffsetY = -localCenterOffsetX * sin + localCenterOffsetY * cos;

    return {
      ...original,
      properties: {
        ...original.properties,
        width: newWidth,
        height: newHeight,
        style: this.nextStyleWithFontScale(
          original,
          width,
          height,
          newWidth,
          newHeight
        )
      },
      geometry: {
        type: original.geometry.type,
        coordinates: [center.x + centerOffsetX, center.y + centerOffsetY] as [
          number,
          number
        ]
      }
    } as Text | Comment;
  }

  protected onDragStart(evt: ClientMouseEvent) {
    if (!super.onDragStart(evt)) return false;

    this.stopEditingText();
    // Start live update tracking for this annotation
    this.store.getState().startLiveUpdate([this.annotation!]);
    return true;
  }

  /**
   * A click (not drag) completing initial placement leaves box/plain-text
   * annotations at the 0x0 size `enableBoxDrawing`/`enableTextDrawing`
   * create them at - invisible, and effectively stuck: their resize
   * handles collapse to a single point with nothing to grab. Give them a
   * sensible default size, centered on the click point, same as if the
   * user had dragged out a small box - `startDrawing()`'s caller can pass
   * a custom one (e.g. a sticky note's fixed square), otherwise falls back
   * to DEFAULT_EMPTY_CLICK_WIDTH/HEIGHT. `fixedSize` text/comments don't
   * need this - they auto-grow to fit content as you type (see
   * TextArea.updateContent).
   */
  private applyDefaultSizeIfEmpty() {
    const defaultSize = this.pendingDefaultSize;
    this.pendingDefaultSize = null;

    const annotation = this.getAnnotation();
    if (!annotation || !(isBox(annotation) || isText(annotation))) return;
    if (annotation.properties.style?.fixedSize) return;
    if (annotation.properties.width > 0 && annotation.properties.height > 0)
      return;

    const width = defaultSize?.width ?? DEFAULT_EMPTY_CLICK_WIDTH;
    const height = defaultSize?.height ?? DEFAULT_EMPTY_CLICK_HEIGHT;
    const [cx, cy] = annotation.geometry.coordinates as [number, number];
    this.store.getState().updateFeature(annotation.id, {
      properties: { ...annotation.properties, width, height },
      geometry: {
        ...annotation.geometry,
        bbox: [cx - width / 2, cy - height / 2, cx + width / 2, cy + height / 2]
      }
    } as Partial<Text | Box>);
  }

  // Capture phase on the window: the textarea stops its mouse events'
  // propagation.
  private onWindowMouseDown = (evt: MouseEvent) => {
    // composedPath()[0]: the real target, even inside a shadow root.
    const target = evt.composedPath()[0];
    this.pressStartedInEditor =
      this.textEditor !== null &&
      target instanceof Node &&
      this.textEditor.contains(target);
  };

  protected onClick = (evt: MouseEvent) => {
    if (this.pressStartedInEditor) {
      this.pressStartedInEditor = false;
      return;
    }
    // A click on a URL inside the content should open the link, not select or
    // edit the annotation. Let native anchor navigation proceed untouched.
    if (isAnnotationLinkTarget(evt.target)) return;
    const container = this.ogma.getContainer();
    if (
      !container ||
      !(evt.target instanceof Node) ||
      !container.contains(evt.target)
    ) {
      this.store.getState().clearSelection();
      this.stopEditing();
      return;
    }
    const { x, y } = this.clientToCanvas(evt);
    if (this.interaction.detect(x, y)?.id !== this.annotation) {
      this.store.getState().clearSelection();
      this.stopEditing();
      return;
    }
    this.activateText();
  };

  private activateText() {
    const annotation = this.getAnnotation();
    if (!annotation) return;
    // The handler stays attached to an already-selected annotation until
    // it's deselected/reselected (attachment is only re-evaluated on
    // selection change - see AnnotationEditor.editFeature), so locking a
    // still-selected annotation wouldn't otherwise block a further click
    // from expanding/entering edit mode on it.
    if (!this.store.getState().options.isEditable(annotation)) return;
    if (
      isComment(annotation) &&
      annotation.properties.mode === COMMENT_MODE_COLLAPSED
    ) {
      this.store.getState().updateFeature(annotation.id, {
        properties: {
          ...annotation.properties,
          mode: COMMENT_MODE_EXPANDED
        }
      });
      this.ogma.view.afterNextFrame();
      this.justActivated = false;
      return;
    }
    if (!this.store.getState().selectedFeatures.has(annotation.id)) {
      return;
    }
    // For comments: first click selects, second click enters edit mode
    if (isComment(annotation) && this.justActivated) {
      this.justActivated = false;
      return;
    }
    if (isText(annotation) || isComment(annotation)) {
      this.startEditingText();
    }
  }

  public startEditingText() {
    if (this.textEditor === null) {
      this.store.setState({ editingFeature: this.annotation });
      this.textEditor = new TextArea(
        this.ogma,
        this.store,
        this.annotation!,
        this.stopEditingText
      );
    }
  }

  protected onDragEnd(evt: ClientMouseEvent) {
    if (!super.onDragEnd(evt)) return false;

    // Clear drawing flag BEFORE committing so the commit creates a history entry
    const state = this.store.getState();
    if (state.drawingFeature === this.annotation) {
      this.store.setState({ drawingFeature: null });
    }

    const currentPos = this.clientToCanvas(evt);
    const dx = currentPos.x - (this.dragStartPoint?.x || 0);
    const dy = currentPos.y - (this.dragStartPoint?.y || 0);
    // One-shot: only ever set by startDrawing(), for this same initial
    // placement drag - consume it now regardless of which branch runs
    // below, so a later resize-handle drag of this same annotation never
    // picks up a stale value.
    const autoEdit = this.autoEditAfterDrag;
    this.autoEditAfterDrag = false;

    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) {
      this.clearDragState();
      this.applyDefaultSizeIfEmpty();
      this.activateText();
    } else {
      this.commitChange();
      const annotation = this.getAnnotation();
      if (
        autoEdit &&
        annotation &&
        (isText(annotation) || isComment(annotation))
      ) {
        this.startEditingText();
      }
    }

    this.hoveredHandle = undefined;
    this.dragStartPoint = undefined;
    this.dragging = false;

    return true;
  }

  private getCornerCursor(cornerIndex: number): Cursor {
    // Return resize cursors based on corner position
    return cornerCursors[cornerIndex];
  }

  private getEdgeCursor(edge: EdgeType): Cursor {
    // Return resize cursors based on edge direction
    switch (edge) {
      case EdgeType.TOP:
      case EdgeType.BOTTOM:
        return cursors.nsResize; // vertical resize
      case EdgeType.LEFT:
      case EdgeType.RIGHT:
        return cursors.ewResize; // horizontal resize
      default:
        return cursors.default;
    }
  }

  public stopEditing(): void {
    super.stopEditing();
    this.commitChange();
    this.stopEditingText();
  }

  public stopEditingText = () => {
    if (this.textEditor) {
      // Clear drawing flag before destroying editor if this was a newly drawn feature
      // This ensures the final commit creates a history entry
      const state = this.store.getState();
      if (state.drawingFeature === this.annotation) {
        this.store.setState({ drawingFeature: null });
      }

      this.textEditor.destroy();
    }
    this.textEditor = null;
    this.store.setState({ editingFeature: null });
  };

  /**
   * @param options.defaultSize Size to fall back to if the user completes
   * placement with a click instead of dragging one out - see
   * applyDefaultSizeIfEmpty(). Omit to use DEFAULT_EMPTY_CLICK_WIDTH/HEIGHT.
   * @param options.autoEditAfterDrag Also enter edit mode when placement
   * completes via a drag, not just a no-drag click (which always enters
   * edit mode for text/comments). Off by default: box/text
   * dragged out the normal way still need a follow-up click to start
   * typing, same as today.
   */
  public startDrawing(
    id: Id,
    x: number,
    y: number,
    options?: {
      defaultSize?: { width: number; height: number };
      autoEditAfterDrag?: boolean;
    }
  ) {
    this.annotation = id;
    this.pendingDefaultSize = options?.defaultSize ?? null;
    this.autoEditAfterDrag = options?.autoEditAfterDrag ?? false;
    // Set up to drag the bottom-right corner (corner index 2)
    this.hoveredHandle = {
      type: HandleType.CORNER,
      corner: 2
    };
    this.store.setState({ hoveredHandle: 2, hoveredFeature: this.annotation });
    this.dragging = true;
    const pos = this.ogma.view.graphToScreenCoordinates({ x, y });
    this.dragStartPoint = pos;
    // Disable ogma panning
    this.disablePanning();

    const clientPos = containerToClientPosition(pos, this.ogma.getContainer());

    // Start live update
    this.onDragStart({
      clientX: clientPos.x,
      clientY: clientPos.y
    } as MouseEvent);
  }

  public setAnnotation(annotation: Text | Comment | null): void {
    if (annotation && isComment(annotation)) {
      this.justActivated = true;
    }
    super.setAnnotation(annotation);
    this.pressStartedInEditor = false;
    const win = getBrowserWindow();
    if (win) {
      win.removeEventListener(
        "mousedown",
        this.onWindowMouseDown as EventListener,
        true
      );
      if (annotation)
        win.addEventListener(
          "mousedown",
          this.onWindowMouseDown as EventListener,
          true
        );
    }
    // if it's a collapsed comment, expand it
    if (
      annotation &&
      isComment(annotation) &&
      annotation.properties.mode === COMMENT_MODE_COLLAPSED
    ) {
      this.store.getState().updateFeature(annotation.id, {
        properties: {
          ...annotation.properties,
          mode: COMMENT_MODE_EXPANDED
        }
      });
    }
  }
}
