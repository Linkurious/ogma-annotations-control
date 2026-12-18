import { Ogma, type Point } from "@linkurious/ogma";
import {
  EVT_DRAG_END,
  EVT_DRAG,
  EVT_DRAG_START,
  NONE,
  cursors
} from "../constants";
import { Store } from "../store";
import { Annotation, ClientMouseEvent, Cursor, Id } from "../types";
import {
  clientToContainerPosition,
  containerToClientPosition,
  getBrowserWindow
} from "../utils/utils";
import { suspendNodeDetection, suspendPanAndDrag } from "../utils/interactions";
import { isAnnotationLinkTarget } from "../utils/rendering";

// Moves over a handle of some handler's annotation - see clearHandleHover.
const handleHoverMoves = new WeakSet<object>();

// Presses (InteractionController records a new point object for each) that
// have started an annotation drag - see Handler.startDragFromPress.
const draggedPresses = new WeakSet<Point>();

export abstract class Handler<
  T extends Annotation,
  Handle
> extends EventTarget {
  protected annotation: Id | null = null;
  protected ogma: Ogma;
  protected dragging: boolean = false;
  protected dragStartPoint?: Point;
  protected hoveredHandle?: Handle;
  private releasePanAndDrag?: () => void;
  protected store: Store;
  protected draggingWasEnabled: boolean = true;
  private releaseNodeDetection?: () => void;
  private liveUpdatesAtDragStart?: Set<string>;

  constructor(ogma: Ogma, store: Store) {
    super();
    this.store = store;
    this.ogma = ogma;
    this.store.subscribe(
      (state) => state.features,
      (curr) => {
        if (this.isActive() && !curr[this.annotation!]) this.stopEditing();
      }
    );
  }

  handleMouseMove = (evt: ClientMouseEvent): void => {
    // Don't intercept events on textarea - let it handle text selection
    if ((evt as MouseEvent).target instanceof HTMLTextAreaElement) return;

    if (!this.isActive()) return;

    if (this.dragging) {
      if (this.dragStartPoint) this.onDrag(evt);
      return;
    }
    if (this.startDragFromPress(evt)) return;

    // Another drag owns the pointer (an Ogma node, or another annotation):
    // nothing to hover. InteractionController doesn't update the hover
    // during a drag either, so a hover set here would stay stuck.
    // The store's hovered handle is the dragged one's.
    if (this.store.getState().isDragging) {
      this.hoveredHandle = undefined;
      return;
    }

    // This listens on the window, so it also sees moves outside the graph.
    // There the annotation can't be hovered (InteractionController clears
    // the hover on mouseleave), even with a button held: only a drag in
    // progress, or one starting from the press above, keeps following.
    if (this.isOutsideContainer(evt)) {
      this.clearHandleHover(evt);
      return;
    }
    this.detectHandle(evt, this.ogma.view.getZoom());
    if (this.hoveredHandle) handleHoverMoves.add(evt);
  };

  /**
   * Starts a drag from the current press if it was on one of this
   * annotation's handles - the drag starts on the first move, not on
   * mousedown, which this handler may not have seen (it can attach in the
   * middle of the press). Returns whether the drag started.
   */
  private startDragFromPress(evt: ClientMouseEvent): boolean {
    const state = this.store.getState();
    const press = state.mousePressPoint;
    // Tried once per press if this handler turns the drag down: retrying on
    // every move would flip the hover, cursor and panning back and forth.
    // And one press drags one annotation, even when several selected ones
    // have a handle under it.
    if (
      !state.mousePressed ||
      !press ||
      // Another drag (an Ogma node, or another annotation) owns this press:
      // an annotation moving under its point mustn't be grabbed mid-way.
      state.isDragging ||
      press === this.rejectedPress ||
      draggedPresses.has(press)
    )
      return false;

    // Hit-test where the button went down, not where the pointer is now: a
    // quick first move can already be off a small handle like an arrow's
    // end. Not the handle cached from the last move either: it can be stale
    // if the view panned under a still pointer, or if the press switched
    // this shared handler to another annotation.
    const cursor = this.getCursor();
    this.detectHandle(this.pressPosition(press), this.ogma.view.getZoom());
    if (!this.hoveredHandle) return false;

    if (!this.onDragStart(evt)) {
      // Turned down (a locked connector tip): no drag to announce, and no
      // dragend would ever follow. Put back the hover and cursor that
      // InteractionController set for this move, which the hit test above
      // replaced with the press point's.
      this.rejectedPress = press;
      this.clearHandleHover();
      if (this.store.getState().hoveredFeature !== state.hoveredFeature)
        this.store.getState().setHoveredFeature(state.hoveredFeature);
      this.setCursor(cursor);
      return false;
    }
    // From the press, not this move (onDragStart sets it to the pointer):
    // or the annotation would trail the pointer by this first move.
    this.dragStartPoint = press;
    this.claimPress();
    this.dispatchEvent(
      new CustomEvent(EVT_DRAG_START, {
        detail: {
          id: this.annotation,
          position: { x: evt.clientX, y: evt.clientY }
        }
      })
    );
    this.disablePanning();
    return true;
  }

  // The press point (graph coordinates, so it follows the view) as the
  // client position detectHandle expects.
  private pressPosition(point: Point): ClientMouseEvent {
    const { x, y } = containerToClientPosition(
      this.ogma.view.graphToScreenCoordinates(point),
      this.ogma.getContainer()
    );
    return { clientX: x, clientY: y };
  }

  handleMouseDown = (evt: MouseEvent): void => {
    // Don't intercept events on textarea - let it handle text selection
    if (evt.target instanceof HTMLTextAreaElement) return;
    // Don't intercept clicks on URL links inside annotation content - let the
    // browser open the link instead of starting selection/handle detection.
    if (isAnnotationLinkTarget(evt.target)) return;

    if (!this.isActive() || this.dragging) return;

    // Detect handle if not already set (e.g., when clicking without moving)
    if (!this.hoveredHandle) {
      this.detectHandle(evt, this.ogma.view.getZoom());
    }
  };

  // The last mousemove that went through the container (capture phase, so
  // before this handler's window listener sees the same event). Comparing
  // events rather than checking `container.contains(evt.target)` also works
  // when the graph is inside a shadow root, where a window listener only
  // sees the shadow host as the target.
  private lastMoveInside: Event | null = null;
  // The press (InteractionController records a new point object for each)
  // whose drag this handler turned down - see handleMouseMove.
  private rejectedPress: Point | null = null;
  private markMoveInside = (evt: Event) => {
    this.lastMoveInside = evt;
  };

  private isOutsideContainer(evt: ClientMouseEvent): boolean {
    // Plain objects (synthetic calls) aren't real moves outside anything.
    if (!(evt instanceof Event) || !this.ogma.getContainer()) return false;
    return evt !== this.lastMoveInside;
  }

  /** Marks the current press as having started an annotation drag, so no
   * other handler starts one from it too. For drags started on mousedown,
   * outside startDragFromPress. */
  protected claimPress() {
    const press = this.store.getState().mousePressPoint;
    if (press) draggedPresses.add(press);
  }

  /**
   * Drops this handler's own handle hover, when the pointer (as of `evt`)
   * isn't over one of its handles. The hovered annotation and the cursor
   * are InteractionController's (it runs first on every mousemove):
   * resetting them here would wipe out the hover of whatever other
   * annotation is under the pointer. Nor is the store's hovered handle
   * reset if another handler (several are attached when annotations of
   * different types are selected) has a handle under this same move.
   */
  protected clearHandleHover(evt?: ClientMouseEvent) {
    this.hoveredHandle = undefined;
    if (evt && handleHoverMoves.has(evt)) return;
    if (this.store.getState().hoveredHandle !== NONE) {
      this.store.setState({ hoveredHandle: NONE });
    }
  }

  // A single drag can call this twice (onDragStart, then its caller):
  // suspend once, so one restorePanning ends it.
  protected disablePanning = () => {
    this.releasePanAndDrag ??= suspendPanAndDrag(this.ogma);
    this.releaseNodeDetection ??= suspendNodeDetection(this.ogma);
    // Every drag start comes through here: what's in flight already isn't
    // the drag's to cancel (see cancelDrag).
    this.liveUpdatesAtDragStart ??= new Set(
      Object.keys(this.store.getState().liveUpdates)
    );
  };

  // Only undoes what disablePanning did: called with no drag in progress
  // (a rejected one, a detach), it leaves the host's settings alone.
  protected restorePanning = () => {
    this.releasePanAndDrag?.();
    this.releasePanAndDrag = undefined;
    this.releaseNodeDetection?.();
    this.releaseNodeDetection = undefined;
    this.liveUpdatesAtDragStart = undefined;
  };

  // Capture phase on the window, so UI under the pointer that stops the
  // release's propagation (host UI, the editor's textarea) can't leave the
  // drag running. A release inside the graph is still handleMouseUp's, in
  // the bubble phase: after InteractionController.onMouseUp, which reads
  // isDragging to tell a click from the end of a drag. If its propagation
  // was stopped, end the drag before the click that follows the release
  // reaches anything (it would hit-test the annotation where it was before
  // the drag), or right after the event if no click follows.
  private handleMouseUpCapture = (evt: MouseEvent): void => {
    if (!this.dragging) return;
    const container = this.ogma.getContainer();
    const win = getBrowserWindow();
    if (!container || !win || !evt.composedPath().includes(container)) {
      this.handleMouseUp(evt);
      return;
    }
    const end = () => {
      win.removeEventListener("click", end, true);
      clearTimeout(timer);
      if (this.dragging) this.handleMouseUp(evt);
    };
    win.addEventListener("click", end, true);
    const timer = setTimeout(end);
  };

  handleMouseUp = (evt: MouseEvent): void => {
    if (!this.isActive()) return;
    if (!this.dragging) {
      return;
    }
    this.restorePanning();
    this.onDragEnd(evt);
    this.dispatchEvent(
      new CustomEvent(EVT_DRAG_END, {
        detail: {
          id: this.annotation,
          position: {
            x: evt.clientX,
            y: evt.clientY
          }
        }
      })
    );
  };

  cancelEdit() {
    if (!this.isActive() || this.annotation === null) return;
    this.clearDragState();
  }

  // Keyboard events
  handleKeyDown?(evt: KeyboardEvent): void;
  handleKeyUp?(evt: KeyboardEvent): void;

  protected clearDragState() {
    this.dragging = false;
    this.dragStartPoint = undefined;
    this.hoveredHandle = undefined;
    this.restorePanning();
    this.setCursor(cursors.default);
  }

  protected commitChange() {
    if (!this.getAnnotation()) return;
    // Commit all live updates to create a single history entry
    this.store.getState().commitLiveUpdates();
  }

  /**
   * Detects which handle is being hovered over.
   * @param evt Mouse event
   */
  protected abstract detectHandle(evt: ClientMouseEvent, zoom: number): void;
  /**
   * Handles the dragging of the selected handle.
   * @param evt Mouse event
   */
  protected onDrag(_evt: ClientMouseEvent): void {
    this.dispatchEvent(new Event(EVT_DRAG));
  }

  protected onClick = (_evt: MouseEvent): void => {};
  protected onDragStart(evt: ClientMouseEvent) {
    if (!this.isActive()) return false;
    this.dragging = true;
    this.dragStartPoint = this.clientToCanvas(evt);
    this.disablePanning();
    return true;
  }

  protected onDragEnd(_evt: ClientMouseEvent) {
    if (!this.isActive()) return false;
    this.restorePanning();
    this.dragging = false;
    return true;
  }

  protected clientToCanvas(evt: ClientMouseEvent): Point {
    const ogma = this.ogma;
    const screenPoint = clientToContainerPosition(evt, ogma.getContainer());
    return ogma.view.screenToGraphCoordinates(screenPoint);
  }

  setAnnotation(annotation: T | null): void {
    // Guard against null container (e.g., in headless tests)
    const container: HTMLElement | null = this.ogma.getContainer();
    const win = container ? getBrowserWindow() || container : null;

    // Remove before re-adding: setAnnotation can be called again while
    // already active (switching to another same-type sibling), and without
    // this each call would pile on another copy of these listeners.
    if (container && win) {
      win.removeEventListener("mousemove", this.handleMouseMove);
      container.removeEventListener("mousemove", this.markMoveInside, true);
      win.removeEventListener("mouseup", this.handleMouseUp);
      win.removeEventListener("mouseup", this.handleMouseUpCapture, true);
      container.removeEventListener("mousedown", this.handleMouseDown, true);
      win.removeEventListener("click", this.onClick as EventListener);
    }

    // Detached, or switched to another annotation, in the middle of a drag
    // (undo, a remote update, code changing the selection): cancel it, or
    // the store would stay in drag mode and no hover would work anymore.
    if (
      this.dragging &&
      this.annotation !== null &&
      annotation?.id !== this.annotation
    )
      this.cancelDrag();

    this.annotation = annotation ? annotation.id : null;
    if (this.annotation !== null) {
      if (container && win) {
        win.addEventListener("mousemove", this.handleMouseMove);
        container.addEventListener("mousemove", this.markMoveInside, true);
        win.addEventListener("mouseup", this.handleMouseUp, false);
        win.addEventListener("mouseup", this.handleMouseUpCapture, true);
        container.addEventListener("mousedown", this.handleMouseDown, true);
        // Let annotation UI stop propagation before outside-click handling.
        win.addEventListener("click", this.onClick as EventListener);
      }
    } else {
      this.clearDragState();
      this.setCursor(cursors.default);
    }
  }

  /**
   * Drops the drag in progress without applying it. Not a dragend: nothing
   * was dragged anywhere, and listeners (the host, comment drawing) would
   * take it for a finished drag.
   */
  private cancelDrag() {
    const state = this.store.getState();
    // Only the drag's own changes (the annotation, and arrows linked to it
    // that followed): others in flight, like a comment's typed text, stay.
    const before = this.liveUpdatesAtDragStart ?? new Set<string>();
    state.clearLiveUpdates(
      Object.keys(state.liveUpdates).filter((id) => !before.has(id))
    );
    if (state.drawingFeature === this.annotation)
      this.store.setState({ drawingFeature: null });
    this.onDragCancel();
    this.clearDragState();
    // The drag mode AnnotationEditor set on dragstart, and clears on dragend.
    this.store.setState({ isDragging: false });
  }

  /** Resets a handler's own per-drag state when a drag is cancelled:
   * onDragEnd does it when one ends. */
  protected onDragCancel(): void {}

  /** Is `id` the annotation this handler is currently tracking? */
  isAnnotation(id: Id): boolean {
    return this.annotation === id;
  }

  getAnnotation(withLiveUpdates?: boolean): T | undefined {
    const state = this.store.getState();
    const annotation = state.getFeature(this.annotation!);
    if (!withLiveUpdates) {
      return annotation as T | undefined;
    }
    const liveUpdates = state.liveUpdates[this.annotation!];
    if (annotation && liveUpdates) {
      return { ...annotation, ...liveUpdates } as T;
    }
    return annotation as T | undefined;
  }

  private getCursor(): Cursor {
    const container = this.ogma.getContainer()?.firstChild;
    return ((container as HTMLElement | null)?.style.cursor ||
      cursors.default) as Cursor;
  }

  protected setCursor(cursor: Cursor) {
    const container = this.ogma.getContainer()?.firstChild;
    if (container) (container as HTMLElement).style.cursor = cursor;
  }

  stopEditing() {
    if (!this.isActive()) return;
    this.setAnnotation(null);
  }

  cancelDrawing() {
    if (!this.isActive()) return;
    // Only delete the annotation if it's being drawn (not an existing annotation being edited)
    const state = this.store.getState();
    if (state.drawingFeature === this.annotation) {
      state.removeFeature(this.annotation!);
      // Otherwise drawingFeature stays stuck on the now-deleted id and
      // isDrawing() keeps reporting true forever after a cancel.
      this.store.setState({ drawingFeature: null });
    }
    this.stopEditing();
  }

  isActive() {
    return this.annotation !== null;
  }
}
