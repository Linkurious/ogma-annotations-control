import { Ogma } from "@linkurious/ogma";
import { Index } from "./spatialIndex";
import { cursors, EVT_CLICK, NONE } from "../constants";
import { Store } from "../store";
import {
  Annotation,
  detectArrow,
  detectBox,
  detectComment,
  detectText,
  Cursor,
  isArrow,
  isBox,
  isComment,
  isPolygon,
  isText,
  Text
} from "../types";
import { detectPolygon } from "../types/features/Polygon";
import { suspendPanAndDrag } from "../utils/interactions";
import { clientToContainerPosition, getBrowserWindow } from "../utils/utils";
import { isAnnotationLinkTarget, isUIEvent } from "../utils/rendering";

// AnnotationEditor-only signal - not in constants.ts, which is wildcard
// re-exported from the package root and so would otherwise leak this.
export const EVT_MOUSEDOWN_ANNOTATION = "mousedown-annotation";

export class InteractionController extends EventTarget {
  private query = {
    minX: Infinity,
    minY: Infinity,
    maxX: Infinity,
    maxY: Infinity
  };
  private suppressClickUntil = 0;

  // Track mousedown state for drag detection
  private mouseDownState: {
    annotation: Annotation | null;
    screenX: number;
    screenY: number;
    hasMoved: boolean;
    // Was `annotation` selected before this gesture started? onMouseDown
    // below adds a not-yet-selected ctrl/meta click to the selection right
    // away, so a drag that follows without releasing still moves it - if
    // onMouseUp's click-completion then toggled ctrl/meta again unconditionally,
    // it would immediately undo that same add on a plain click release.
    wasSelected: boolean;
  } | null = null;

  private readonly DRAG_THRESHOLD = 3; // pixels

  // Whether the pointer is inside the container, as of its last
  // mousemove/mouseleave - see onMouseLeave.
  private pointerInside = false;
  private unsubscribeDragging: () => void;
  private destroyed = false;
  // Whether the latest press started in an annotation's text editor - see
  // isEditorPressClick.
  private pressInEditor = false;

  // A locked annotation never attaches a Handler, so Handler.disablePanning() never runs either - handled here instead.
  private releasePanAndDrag?: () => void;

  constructor(
    private ogma: Ogma,
    private store: Store,
    private index: Index
  ) {
    super();
    const container = this.ogma.getContainer();

    // use native mousemove event to detect hover,
    // so that we can allow interactivity in the
    // SVG and DOM layers

    if (container) {
      container.addEventListener("mousemove", this.onMouseMove, {
        passive: true,
        capture: true
      });
      // Add click event for selection
      container.addEventListener("click", this.onMouseClick, {
        passive: true,
        capture: true
      });
      // Two listeners, deliberately on different phases:
      //
      // - onMouseDownArm (capture:true, fires first): Ogma's own inner
      //   wrapper stops propagation on mousedown when it lands on a node or
      //   edge, so a bubble-phase listener on the (outer) container never
      //   sees that event at all. That silently broke every gesture that
      //   starts by grabbing an existing annotation handle sitting exactly
      //   on a node/edge - e.g. detaching a comment connector's node-side
      //   tip - since the "missed mousedown" recovery in
      //   Handler.handleMouseMove (base.ts) depends on the
      //   mousePressed/mousePressPoint state this sets. It does the bare
      //   minimum so it stays correct regardless of what Ogma does next.
      // - onMouseDown (capture:false, fires later, possibly not at all on a
      //   node/edge hit): does hit-testing and selection. This needs the
      //   *late* timing - e.g. sticky-note placement creates the note from
      //   Ogma's own internal mousedown handling, and this listener must
      //   run after that so the note already exists to be found/selected.
      container.addEventListener("mousedown", this.onMouseDownArm, {
        passive: true,
        capture: true
      });
      container.addEventListener("mousedown", this.onMouseDown, {
        passive: true,
        capture: false
      });
      container.addEventListener("mouseup", this.onMouseUp, {
        passive: true,
        capture: true
      });
      container.addEventListener("wheel", this.onWheel, {
        passive: false,
        capture: true
      });
      container.addEventListener("mouseleave", this.onMouseLeave, {
        passive: true
      });
      // onMouseUp only hears releases inside the container: without this, a
      // press released outside would stay "pressed", and a later move over
      // the selected annotation could start a drag with no button down.
      // (The same window as the handlers' own listeners.)
      const win = getBrowserWindow();
      // Capture phase, so host UI under the pointer that stops the
      // release's propagation can't leave the press "pressed".
      win?.addEventListener("mouseup", this.onWindowMouseUp as EventListener, {
        passive: true,
        capture: true
      });
      // Capture phase: the editor's textarea stops its mouse events'
      // propagation.
      win?.addEventListener(
        "mousedown",
        this.onWindowMouseDown as EventListener,
        {
          passive: true,
          capture: true
        }
      );
    }

    // Ogma's own node dragging doesn't go through this controller's
    // mousedown/mousemove handling below, so isDragging (which gates hover
    // updates in onMouseMove) never got set for it - hover stayed live and
    // kept updating hoveredFeature for the whole gesture. Track native node
    // drags through Ogma's own events too, so hover - and anything gated on
    // isDragging - turns off for the duration, same as an annotation drag.
    this.ogma.events.on("nodesDragStart", this.onNativeDragStart);
    this.ogma.events.on("nodesDragEnd", this.onNativeDragEnd);

    // A drag that ends outside the graph left it during the drag, when
    // onMouseLeave kept the hover - clear it once the drag has ended. In a
    // microtask: isDragging goes false in the middle of the handler's own
    // drag-end code (its commit), which may still set a cursor afterwards.
    this.unsubscribeDragging = this.store.subscribe(
      (state) => state.isDragging,
      (isDragging) => {
        if (isDragging) return;
        queueMicrotask(this.clearHoverIfOutside);
      }
    );
  }

  private onNativeDragStart = () => {
    this.store.getState().setHoveredFeature(null);
    this.store.setState({ isDragging: true });
  };

  private onNativeDragEnd = () => {
    this.store.setState({ isDragging: false });
  };

  detect(x: number, y: number, thresholdOverride?: number): Annotation | null {
    let result: Annotation | null = null;
    const state = this.store.getState();
    const threshold = thresholdOverride ?? state.options.detectMargin;
    this.query.minX = x - threshold;
    this.query.minY = y - threshold;
    this.query.maxX = x + threshold;
    this.query.maxY = y + threshold;
    // broad phase
    const hit = this.index.query(this.query);

    if (hit.length === 0) return null;

    // Thin/small targets take priority over area-filling ones that happen
    // to overlap the same point (e.g. an arrow endpoint inside a polygon
    // must resolve to the arrow, not the polygon underneath it). Comments
    // are the one exception above arrows: a comment's own rigid-linked
    // connector routinely overlaps its (much larger) box right where a
    // user clicks to grab it, so arrow-first meant dragging the comment
    // could drag the connector instead, detaching it. Texts don't get the
    // same bump - nothing forces a text/arrow overlap the way a comment's
    // rigid link does, and bumping texts too would make an arrow endpoint
    // that merely sits inside an unrelated text unreachable, the exact
    // regression this priority order exists to prevent.
    const DETECT_PRIORITY: Record<string, number> = {
      comment: 0,
      arrow: 1,
      text: 2,
      box: 3,
      polygon: 3
    };
    const ordered = [...hit].sort(
      (a, b) =>
        (DETECT_PRIORITY[a.properties.type] ?? 9) -
        (DETECT_PRIORITY[b.properties.type] ?? 9)
    );

    // narrow phase
    for (const item of ordered) {
      // spatial index is not reliable in regards to real geometries
      const feature = state.getFeature(item.id)!;
      if (isArrow(feature)) {
        if (detectArrow(feature, { x, y }, threshold)) {
          result = feature;
          break;
        }
      } else if (isBox(feature)) {
        if (detectBox(feature, { x, y }, 0, 1, threshold)) {
          result = feature;
          break;
        }
      } else if (isPolygon(feature)) {
        if (detectPolygon(feature, { x, y }, threshold)) {
          result = feature;
          break;
        }
      } else if (isComment(feature)) {
        if (
          detectComment(
            feature,
            { x, y },
            threshold,
            state.sin,
            state.cos,
            state.zoom
          )
        ) {
          result = feature;
          break;
        }
      } else if (isText(feature)) {
        // texts are screen aligned
        if (
          detectText(
            feature as Text,
            { x, y },
            threshold,
            state.revSin,
            state.revCos,
            state.zoom
          )
        ) {
          result = feature;
          break;
        }
      }
    }
    return result;
  }

  private onMouseMove = (evt: MouseEvent) => {
    this.pointerInside = true;
    const screenPoint = clientToContainerPosition(
      evt,
      this.ogma.getContainer()
    );
    const state = this.store.getState();

    // Handle drag detection
    if (this.mouseDownState && !state.isDragging) {
      const dx = evt.clientX - this.mouseDownState.screenX;
      const dy = evt.clientY - this.mouseDownState.screenY;
      const distance = Math.sqrt(dx * dx + dy * dy);

      if (distance > this.DRAG_THRESHOLD) {
        this.mouseDownState.hasMoved = true;
        // The handler will set isDragging=true via dragstart event
        // No need to do anything else here
      }
    }

    // Don't update hover during drag
    if (state.isDragging) return;

    const { x, y } = this.ogma.view.screenToGraphCoordinates(screenPoint);
    const annotation = this.detect(x, y);

    // Update hover state
    const newHoveredId = annotation?.id ?? null;
    const currentHoveredId = state.hoveredFeature;
    if (newHoveredId !== currentHoveredId) {
      state.setHoveredFeature(newHoveredId);
    }

    this.setCursor(newHoveredId === null ? cursors.default : cursors.pointer);
  };

  // onMouseMove only sees moves inside the container, so the hover (and the
  // pointer cursor) would otherwise stay on the last annotation under the
  // pointer once it leaves the graph.
  // A drag keeps its hover and cursor while it's outside, until it ends
  // (see the isDragging subscription in the constructor).
  private onMouseLeave = () => {
    this.pointerInside = false;
    if (!this.store.getState().isDragging) this.clearHover();
  };

  // Every press on the page, so a press outside resets it too.
  private onWindowMouseDown = (evt: MouseEvent) => {
    // composedPath()[0]: the real target, even inside a shadow root.
    const target = evt.composedPath()[0];
    // The editor's own textarea, not one a host app put in the graph.
    this.pressInEditor =
      target instanceof HTMLTextAreaElement &&
      target.closest(".ogma-annotation-text-editor") !== null &&
      !!this.ogma.getContainer()?.contains(target);
  };

  /**
   * Whether the click `evt` ends a press that started in an annotation's
   * text editor: selecting its text and releasing elsewhere still makes the
   * browser fire `click` (on the common ancestor of the press and release
   * targets), which isn't a click on what it's released over. Not for
   * keyboard-activated clicks (`detail` 0), which have no press.
   */
  public isEditorPressClick(evt: MouseEvent): boolean {
    return this.pressInEditor && evt.detail > 0;
  }

  private onWindowMouseUp = (evt: MouseEvent) => {
    // A release inside the container is onMouseUp's (it runs after this
    // capture listener, and needs the press to tell a click). One outside
    // ends the press the same way, but isn't a click.
    const container = this.ogma.getContainer();
    if (container && evt.composedPath().includes(container)) return;
    this.mouseDownState = null;
    this.endPress();
  };

  // Clears the press state and restores the panning/dragging a press on a
  // locked annotation turned off (see onMouseDown).
  private endPress() {
    if (this.store.getState().mousePressed) {
      this.store.setState({ mousePressed: false, mousePressPoint: null });
    }
    this.releasePanAndDrag?.();
    this.releasePanAndDrag = undefined;
  }

  private clearHoverIfOutside = () => {
    // Queued before destroy() but run after it: leave the cursor alone, it
    // may already belong to another controller on the same Ogma instance.
    if (this.destroyed) return;
    if (!this.pointerInside && !this.store.getState().isDragging) {
      this.clearHover();
    }
  };

  /** Clears the hovered annotation and handle, and resets the cursor. */
  private clearHover() {
    const state = this.store.getState();
    if (state.hoveredFeature !== null) state.setHoveredFeature(null);
    if (state.hoveredHandle !== NONE)
      this.store.setState({ hoveredHandle: NONE });
    this.setCursor(cursors.default);
  }

  private onMouseClick = () => {
    // Most click handling is now in mousedown/mouseup
    // Keep this for compatibility, but suppress it during/after drags
    if (Date.now() < this.suppressClickUntil) return;

    // Click event can be ignored if we're handling everything in mousedown/mouseup
  };

  // Capture-phase, fires before Ogma's own handling can stop propagation -
  // see the registration comment in the constructor. Kept intentionally
  // minimal: just the mousePressed/mousePressPoint state that
  // Handler.handleMouseMove (base.ts) needs to recognize a drag starting on
  // its own handle, even when that handle sits exactly on a node/edge.
  private onMouseDownArm = (evt: MouseEvent) => {
    if (Date.now() < this.suppressClickUntil) return;
    if (isAnnotationLinkTarget(evt.target)) return;
    // A press in the editor's textarea selects text: once the pointer left
    // the textarea, Handler.handleMouseMove would find the annotation at
    // this press point and start dragging it.
    if (this.pressInEditor) return;
    // Nor one on the library's own UI over the graph (a toolbar, the style
    // panel): sliding off it with the button held would drag whatever
    // handle is under the press.
    if (isUIEvent(evt)) return;

    const screenPoint = clientToContainerPosition(
      evt,
      this.ogma.getContainer()
    );
    const { x, y } = this.ogma.view.screenToGraphCoordinates(screenPoint);
    this.store.setState({
      mousePressed: true,
      mousePressPoint: { x, y }
    });
  };

  private onMouseDown = (evt: MouseEvent) => {
    if (Date.now() < this.suppressClickUntil) return;

    // A click on a URL inside text/comment content should open the link, not
    // select or edit the annotation. Skip hit-detection and selection entirely
    // and let the browser's native anchor navigation handle it.
    if (isAnnotationLinkTarget(evt.target)) {
      this.mouseDownState = null;
      return;
    }

    const screenPoint = clientToContainerPosition(
      evt,
      this.ogma.getContainer()
    );
    const { x, y } = this.ogma.view.screenToGraphCoordinates(screenPoint);
    const annotation = this.detect(x, y);
    const state = this.store.getState();
    const wasSelected = annotation
      ? state.selectedFeatures.has(annotation.id)
      : false;

    // Record what was clicked, but don't select yet
    this.mouseDownState = {
      annotation,
      screenX: evt.clientX,
      screenY: evt.clientY,
      hasMoved: false,
      wasSelected
    };

    if (annotation && !state.options.isEditable(annotation)) {
      this.releasePanAndDrag ??= suspendPanAndDrag(this.ogma);
    }

    // A not-yet-selected annotation is selected immediately, so its handler
    // is already tracking it in time for a drag that follows without
    // releasing (see wasSelected above for why onMouseUp doesn't also
    // toggle it on a ctrl/meta click).
    if (annotation && !wasSelected) {
      if (evt.ctrlKey || evt.metaKey) {
        state.toggleSelection(annotation.id);
      } else {
        state.setSelectedFeatures([annotation.id]);
      }
    }

    // Each annotation type shares one Handler instance across every
    // annotation of that type (see AnnotationEditor), which tracks a single
    // id at a time - so when two same-type annotations are both selected,
    // only one is draggable. Switch the handler onto whatever's clicked.
    if (annotation) {
      this.dispatchEvent(
        new CustomEvent(EVT_MOUSEDOWN_ANNOTATION, {
          detail: { id: annotation.id }
        })
      );
    }
  };

  private onMouseUp = (evt: MouseEvent) => {
    const state = this.store.getState();
    this.endPress();

    // Releasing over a content link: don't select or emit a click. Native
    // anchor navigation handles it. (mouseDownState was already cleared in
    // onMouseDown for the matching press.)
    if (isAnnotationLinkTarget(evt.target)) {
      this.mouseDownState = null;
      return;
    }

    // Handle click (mousedown + mouseup without significant movement)
    if (
      this.mouseDownState &&
      !this.mouseDownState.hasMoved &&
      !state.isDragging
    ) {
      const annotation = this.mouseDownState.annotation;

      if (annotation) {
        // A ctrl/meta click toggles the *pre-gesture* selection state:
        // onMouseDown already added it above if it wasn't selected before -
        // toggling again here would immediately undo that add.
        if (evt.ctrlKey || evt.metaKey) {
          if (this.mouseDownState.wasSelected)
            state.toggleSelection(annotation.id);
        } else if (!state.selectedFeatures.has(annotation.id)) {
          state.setSelectedFeatures([annotation.id]);
        }
      } else if (!evt.ctrlKey && !evt.metaKey) {
        // Clicked empty space - clear selection
        state.clearSelection();
      }

      // Dispatch click event for UI components to respond
      this.dispatchEvent(
        new CustomEvent(EVT_CLICK, {
          detail: {
            id: annotation?.id ?? null,
            position: {
              x: evt.clientX,
              y: evt.clientY
            }
          }
        })
      );
    }

    this.mouseDownState = null;
  };

  private onWheel = (evt: WheelEvent) => {
    // Don't intercept wheel events on textarea - let it handle its own scrolling
    if (evt.target instanceof HTMLTextAreaElement) return;

    // Check if we're over a scrollable comment
    const screenPoint = clientToContainerPosition(
      evt,
      this.ogma.getContainer()
    );
    const { x, y } = this.ogma.view.screenToGraphCoordinates(screenPoint);
    const annotation = this.detect(x, y);

    if (!annotation || !isComment(annotation)) return;
    const maxHeight = annotation.properties.style?.maxHeight;
    const height = annotation.properties.height;

    // Check if comment has scrollable content
    if (!maxHeight || height <= maxHeight) return;
    // Find the comment's div element and scroll it
    const container = this.ogma.getContainer();
    const commentGroup = container?.querySelector(
      `[data-annotation="${annotation.id}"] .comment-box foreignObject div`
    ) as HTMLDivElement | null;

    if (commentGroup) {
      evt.stopPropagation();
      evt.preventDefault();
      commentGroup.scrollTop += evt.deltaY;
    }
  };

  // Forced cursor that wins over hover-driven updates (null = none)
  private cursorOverride: Cursor | null = null;

  public setCursorOverride(cursor: Cursor | null) {
    this.cursorOverride = cursor;
    this.setCursor(cursor ?? cursors.default);
  }

  public setCursor(cursor: Cursor) {
    const container = this.ogma.getContainer()?.firstChild;
    if (container)
      (container as HTMLElement).style.cursor = this.cursorOverride ?? cursor;
  }

  public setMode(mode: "default" | "add" | "edit" | "link" | "rotate") {
    // TODO: implement mode switching
    // this.store.getState().setMode(mode);
    if (mode === "default") {
      this.setCursor(
        (this.ogma.getOptions().cursor?.default as Cursor) || "default"
      );
    } else if (mode === "add" || mode === "link") {
      this.setCursor(cursors.crosshair);
    } else if (mode === "rotate") {
      this.setCursor(cursors.alias);
    }
  }

  /**
   * Suppress click events for a brief period after drag operations
   * to prevent accidental deselection
   */
  public suppressClicksTemporarily(durationMs: number = 100) {
    this.suppressClickUntil = Date.now() + durationMs;
  }

  destroy() {
    const container = this.ogma.getContainer();
    if (container) {
      // removeEventListener only matches a listener registered with the
      // same capture flag - passing none here defaults to false, so the
      // capture:true listeners below were silently never actually removed
      // (a leak, and onMouseDownArm wasn't even attempted). Every flag here
      // must mirror its addEventListener call in the constructor above.
      container.removeEventListener("mousemove", this.onMouseMove, true);
      container.removeEventListener("click", this.onMouseClick, true);
      container.removeEventListener("mousedown", this.onMouseDownArm, true);
      container.removeEventListener("mousedown", this.onMouseDown, false);
      container.removeEventListener("mouseup", this.onMouseUp, true);
      container.removeEventListener("wheel", this.onWheel, true);
      container.removeEventListener("mouseleave", this.onMouseLeave);
      const win = getBrowserWindow();
      win?.removeEventListener(
        "mouseup",
        this.onWindowMouseUp as EventListener,
        true
      );
      win?.removeEventListener(
        "mousedown",
        this.onWindowMouseDown as EventListener,
        true
      );
    }
    this.ogma.events.off(this.onNativeDragStart);
    this.ogma.events.off(this.onNativeDragEnd);
    this.unsubscribeDragging();
    // Destroyed in the middle of a press: give the host back its panning
    // and node dragging (see suspendPanAndDrag).
    this.mouseDownState = null;
    this.endPress();
    this.destroyed = true;
  }
}
