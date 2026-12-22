import { Ogma, Node, Edge, type Point } from "@linkurious/ogma";
import { Handler } from "./base";
import {
  canDetachArrowEnd,
  canDetachArrowStart,
  isArrowTargetLocked
} from "./comment/helpers";
import { handleDrag } from "./dragging";
import { Links } from "./links";
import { Snap, Snapping } from "./snapping";
import {
  EVT_DRAG,
  SIDE_END,
  TARGET_TYPES,
  SIDE_START,
  cursors,
  handleDetectionThreshold
} from "../constants";
import { Store } from "../store";
import {
  Arrow,
  ArrowProperties,
  ClientMouseEvent,
  Id,
  Side,
  Text,
  detectArrow,
  isBox,
  isPolygon,
  isText
} from "../types";
import {
  containerToClientPosition,
  getArrowSide,
  getBoxCenter,
  getPolygonCenter,
  setArrowEndPoint
} from "../utils/utils";

enum HandleType {
  START = "start",
  END = "end",
  BODY = "body"
}

type Handle = {
  type: HandleType;
  point: Point;
};

export class ArrowHandler extends Handler<Arrow, Handle> {
  private snapping: Snapping;
  private links: Links;
  private snap: Snap | null = null;

  constructor(ogma: Ogma, store: Store, snapping: Snapping, links: Links) {
    super(ogma, store);
    this.snapping = snapping;
    this.links = links;
  }

  protected detectHandle(evt: MouseEvent) {
    const annotation = this.getAnnotation()!;
    const mousePoint = this.clientToCanvas(evt);
    const margin = handleDetectionThreshold; // Larger margin for easier arrow endpoint selection

    const startPoint = annotation.geometry.coordinates[0];
    const endPoint = annotation.geometry.coordinates[1];

    const startDistance = Math.sqrt(
      Math.pow(mousePoint.x - startPoint[0], 2) +
        Math.pow(mousePoint.y - startPoint[1], 2)
    );

    const endDistance = Math.sqrt(
      Math.pow(mousePoint.x - endPoint[0], 2) +
        Math.pow(mousePoint.y - endPoint[1], 2)
    );

    if (startDistance < margin)
      this.grabHandle(HandleType.START, startPoint[0], startPoint[1]);
    else if (endDistance < margin)
      this.grabHandle(HandleType.END, endPoint[0], endPoint[1]);
    else {
      // on the line?
      if (detectArrow(annotation, mousePoint, margin)) {
        this.setCursor(cursors.grab);
        this.hoveredHandle = {
          type: HandleType.BODY,
          point: mousePoint
        };
        this.store.setState({
          hoveredHandle: 2,
          hoveredFeature: this.annotation
        });
      } else {
        this.store.setState({ hoveredHandle: -1, hoveredFeature: null });
        this.hoveredHandle = undefined;
      }
    }
  }

  private grabHandle(type: HandleType, x: number, y: number) {
    this.hoveredHandle = { type, point: { x, y } };
    this.store.setState({
      hoveredHandle: type === HandleType.START ? 0 : 1,
      hoveredFeature: this.annotation
    });
    this.setCursor(cursors.move);
  }

  protected onDrag(evt: MouseEvent) {
    if (!(this.dragStartPoint || !this.hoveredHandle) || !this.isActive())
      return;

    evt.stopPropagation();
    evt.stopImmediatePropagation();

    const handle = this.hoveredHandle!;
    const annotation = this.getAnnotation()!;
    // A copy: the stored feature's own link object must stay as it was
    // until the drag commits.
    const link = { ...annotation.properties.link };
    const mousePoint = this.clientToCanvas(evt);
    this.snap = this.snapping.snap(mousePoint);
    const point = this.snap?.point || mousePoint;
    const event = new CustomEvent(EVT_DRAG, {
      detail: {
        point,
        annotation: this.annotation,
        handle
      }
    });
    // Create updated coordinates
    const newCoordinates = [...annotation.geometry.coordinates];
    if (handle.type === HandleType.BODY) {
      const dx = point.x - handle.point.x;
      const dy = point.y - handle.point.y;
      // Move arrow body and connected annotations
      handleDrag(this.store, this.links, annotation.id, { x: dx, y: dy }, true);
      this.dispatchEvent(event);
      return;
    } else if (handle.type === HandleType.START) {
      newCoordinates[0] = [point.x, point.y];
      if (this.snap) {
        link.start = {
          side: handle.type,
          id: this.snap.id,
          type: this.snap.type,
          magnet: this.links.storedMagnet(this.snap)
        };
      }
    } else if (handle.type === HandleType.END) {
      // Manually dragging the free tip is a normal, elastic drag - even when
      // the other end is pinned to a rigid comment. It must stay free to
      // detach from its current target and be dropped somewhere else (or on
      // nothing); rigidity only governs what happens when the *node* moves
      // (see links.ts), not this handle.
      newCoordinates[1] = [point.x, point.y];
      if (this.snap) {
        link.end = {
          side: handle.type,
          id: this.snap.id,
          type: this.snap.type,
          magnet: this.links.storedMagnet(this.snap)
        };
      }
    }

    // Apply live update to store instead of direct mutation
    this.store.getState().applyLiveUpdate(annotation.id, {
      id: annotation.id,
      properties: { ...annotation.properties, link } as ArrowProperties,
      geometry: {
        type: annotation.geometry.type,
        coordinates: newCoordinates
      }
    });

    this.dispatchEvent(event);
  }
  protected onDragStart(evt: ClientMouseEvent) {
    if (!super.onDragStart(evt)) return false;
    const annotation = this.getAnnotation()!;
    const handle = this.hoveredHandle!;
    const state = this.store.getState();
    if (
      (handle.type === HandleType.END && !canDetachArrowEnd(annotation)) ||
      // Dragging the tip or the body of a comment connector would detach
      // it from its target.
      ((handle.type === HandleType.END || handle.type === HandleType.BODY) &&
        isArrowTargetLocked(
          annotation,
          state.features,
          state.options.canDetach
        )) ||
      (handle.type === HandleType.START && !canDetachArrowStart(annotation))
    ) {
      this.clearDragState();
      return false;
    }
    // Start live update tracking for this annotation
    this.store.getState().startLiveUpdate([this.annotation!]);
    return true;
  }

  protected onDragEnd(evt: ClientMouseEvent) {
    if (!super.onDragEnd(evt)) return false;
    const annotation = this.getAnnotation(true) as Arrow;
    if (this.hoveredHandle) {
      const coordinates = annotation.geometry.coordinates;
      if (this.hoveredHandle.type === HandleType.BODY) {
        const snapStart = this.snapping.snap({
          x: coordinates[0][0],
          y: coordinates[0][1]
        });
        const snapEnd = this.snapping.snap({
          x: coordinates[1][0],
          y: coordinates[1][1]
        });
        if (snapStart) {
          this.links.add(
            annotation,
            HandleType.START,
            snapStart.id,
            snapStart.type,
            snapStart.magnet
          );
        } else if (annotation.properties.link?.start?.type !== "comment") {
          this.links.remove(annotation, SIDE_START);
        }
        if (snapEnd) {
          this.links.add(
            annotation,
            HandleType.END,
            snapEnd.id,
            snapEnd.type,
            snapEnd.magnet
          );
        } else if (annotation.properties.link?.end?.type !== "comment") {
          this.links.remove(annotation, SIDE_END);
        }
      } else if (this.snap) {
        const handle = this.hoveredHandle;
        if (handle.type !== HandleType.BODY)
          this.links.add(
            annotation,
            handle.type,
            this.snap.id,
            this.snap.type,
            this.snap.magnet
          );
      } else if (this.snap === null) {
        const side = this.hoveredHandle.type as Side;
        if (annotation.properties.link && annotation.properties.link[side]) {
          this.links.remove(annotation, side);
          // Preserve the other side's link while removing this side
          const updatedLink = { ...annotation.properties.link };
          delete updatedLink[side];
          this.store.getState().applyLiveUpdate(annotation.id, {
            properties: {
              ...annotation.properties,
              link: updatedLink
            }
          });
        }
      }
    }

    // Clear drawing flag BEFORE committing so the commit creates a history entry
    const state = this.store.getState();
    if (state.drawingFeature === this.annotation) {
      this.store.setState({ drawingFeature: null });
    }

    this.commitChange();
    this.clearDragState();

    this.snap = null;
    return true;
  }

  private snapDrawingStart(annotation: Arrow, x: number, y: number) {
    const snap = this.snapping.snap({ x, y });
    if (snap) {
      const update: Partial<Arrow> = {
        geometry: {
          ...annotation.geometry,
          coordinates: [
            [snap.point.x, snap.point.y],
            annotation.geometry.coordinates[1]
          ]
        },
        properties: {
          ...annotation.properties,
          link: {
            start: {
              side: SIDE_START,
              id: snap.id,
              type: snap.type,
              magnet: this.links.storedMagnet(snap)
            }
          }
        }
      };
      const state = this.store.getState();
      state.applyLiveUpdate(annotation.id, update);
      state.updateFeature(annotation.id, update);
      this.links.add(
        annotation,
        HandleType.START,
        snap.id,
        snap.type,
        snap.magnet
      );
    }
  }

  /**
   * @param options.snapStart Snap and link the start point to whatever is
   * under it (default true). Comment drawing turns it off and snaps once at
   * the end instead, so no stray line shows from the snapped point to the
   * cursor while the mouse is held down.
   */
  public startDrawing(
    id: Id,
    x: number,
    y: number,
    options?: { snapStart?: boolean }
  ) {
    this.annotation = id;
    const annotation = this.getAnnotation()!;
    // ensure linking
    if (options?.snapStart !== false) this.snapDrawingStart(annotation, x, y);
    this.grabHandle(HandleType.END, x, y);
    this.dragging = true;
    this.dragStartPoint = { x, y };

    const clientPos = containerToClientPosition(
      this.ogma.view.graphToScreenCoordinates({ x, y }),
      this.ogma.getContainer()
    );

    // Start live update
    this.onDragStart({ clientX: clientPos.x, clientY: clientPos.y });
  }

  public link(
    arrow: Arrow,
    target: Id | Node | Edge,
    side: Side,
    magnet: Point = { x: 0.5, y: 0 }
  ) {
    // links.add() below mutates arrow.properties.link directly, bypassing the store, so it's refused here too.
    if (!this.store.getState().options.isEditable(arrow)) {
      // eslint-disable-next-line no-console
      console.error(`Cannot link annotation ${arrow.id}: not editable`);
      return;
    }
    let extremity = getArrowSide(arrow, side);
    let snap: Snap | null = null;
    if (target instanceof Node) {
      // move the extremity to the node position
      extremity = target.getPosition();
      // find the snapping point to use
      snap = this.snapping.snapToNodes(extremity, target.toList());
    } else if (target instanceof Edge) {
      // magnet.x is the position along the edge, 0..1
      extremity = this.links.getEdgePoint(target.getId(), magnet.x);
      snap = {
        point: extremity,
        id: target.getId(),
        magnet,
        type: TARGET_TYPES.EDGE
      };
    } else {
      const other = this.store.getState().getFeature(target);
      if (!other) {
        throw new Error(`Annotation with id ${target} not found`);
      }
      if (isText(other) || isBox(other)) {
        // move the extremity to the box/text center position
        extremity = getBoxCenter(other);
        // find snapping point to use
        snap = this.snapping.snapToText(extremity, [other as Text]);
      } else if (isPolygon(other)) {
        // snap from the polygon center onto its outline, and put the
        // extremity there: that's where the stored magnet points
        snap = this.snapping.snapToPolygon(getPolygonCenter(other), [other]);
        if (snap) extremity = snap.point;
      } else {
        throw new Error(
          `Cannot link arrow to annotation of type ${other.properties.type}`
        );
      }
    }
    if (snap) {
      // Writes the link into arrow.properties.link, its magnet in stored
      // format: snap.magnet is absolute, a polygon's is kept relative to its
      // bbox. Storing snap.magnet itself would disagree with the registry.
      this.links.add(arrow, side, snap.id, snap.type, snap.magnet);
      setArrowEndPoint(arrow, side, extremity.x, extremity.y);
      this.store.getState().updateFeature(arrow.id, {
        properties: {
          ...arrow.properties,
          link: { ...arrow.properties.link }
        },
        geometry: {
          type: arrow.geometry.type,
          coordinates: arrow.geometry.coordinates
        }
      });
    }
  }
}
