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
    if (
      !state.mousePressed ||
      !press ||
      // Another drag owns this press: an Ogma node (an annotation moving
      // under its point mustn't be grabbed mid-way), or another annotation
      // (several selected ones can have a handle under one press; the
      // first drag's dragstart has already set isDragging).
      state.isDragging ||
      press === this.rejectedPress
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

    // Taken before onDragStart, which gives back its own suspension when it
    // turns the drag down: so the graph's options don't flip on and off.
    const releasePress = suspendPanAndDrag(this.ogma);
    if (!this.onDragStart(evt)) {
      // Turned down (a locked connector, or its tip): no drag to announce,
      // and no dragend would ever follow. Like a press on a locked
      // annotation (see InteractionController), the press still mustn't
      // pan the graph or drag a node: keep them off until it ends.
      this.holdUntilPressEnds(releasePress);
      // Put back the hover and cursor that InteractionController set for
      // this move, which the hit test above replaced with the press point's.
      this.rejectedPress = press;
      this.clearHandleHover();
      if (this.store.getState().hoveredFeature !== state.hoveredFeature)
        this.store.getState().setHoveredFeature(state.hoveredFeature);
      this.setCursor(cursor);
      return false;
    }
    releasePress();
    // From the press, not this move (onDragStart sets it to the pointer):
    // or the annotation would trail the pointer by this first move.
    this.dragStartPoint = press;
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

  // Calls `release` once the current press ends (InteractionController
  // clears mousePressed on any release, inside the graph or not). Watches
  // the store rather than this handler's own mouseup listener, which is
  // gone if the handler detaches before the release.
  private holdUntilPressEnds(release: () => void) {
    if (!this.store.getState().mousePressed) return release();
    const unsubscribe = this.store.subscribe(
      (state) => state.mousePressed,
      (pressed) => {
        if (pressed) return;
        unsubscribe();
        release();
      }
    );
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
  };

  // Only undoes what disablePanning did: called with no drag in progress
  // (a rejected one), it leaves the host's settings alone.
  protected restorePanning = () => {
    this.releasePanAndDrag?.();
    this.releasePanAndDrag = undefined;
    this.releaseNodeDetection?.();
    this.releaseNodeDetection = undefined;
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
    if (this.dragging) this.abandonDrag();
    else this.clearDragState();
  }

  /**
   * Ends a drag that is cut short (the handler detached or cancelled
   * mid-drag: undo, a remote update, code changing the selection) without
   * applying it. No dragend follows such a drag, so the store's drag mode
   * (set on dragstart) is ended here: annotation drags don't start while
   * it's on, so it would otherwise block every later one.
   */
  private abandonDrag() {
    const state = this.store.getState();
    if (this.annotation !== null) state.clearLiveUpdates([this.annotation]);
    this.clearDragState();
    if (state.isDragging) this.store.setState({ isDragging: false });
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
      container.removeEventListener("mousedown", this.handleMouseDown, true);
      win.removeEventListener("click", this.onClick as EventListener);
    }

    if (this.dragging && (annotation?.id ?? null) !== this.annotation)
      this.abandonDrag();

    this.annotation = annotation ? annotation.id : null;
    if (this.annotation !== null) {
      if (container && win) {
        win.addEventListener("mousemove", this.handleMouseMove);
        container.addEventListener("mousemove", this.markMoveInside, true);
        win.addEventListener("mouseup", this.handleMouseUp, false);
        container.addEventListener("mousedown", this.handleMouseDown, true);
        // Let annotation UI stop propagation before outside-click handling.
        win.addEventListener("click", this.onClick as EventListener);
      }
    } else {
      this.clearDragState();
      this.setCursor(cursors.default);
    }
  }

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
