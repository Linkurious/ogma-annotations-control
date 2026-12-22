import type { EdgeId, Ogma, Point } from "@linkurious/ogma";
import { nanoid as getId } from "nanoid";
import { SIDE_END, SIDE_START, TARGET_TYPES } from "../../constants";
import { Store } from "../../store";
import type {
  Annotation,
  Arrow,
  Id,
  Magnet,
  TargetType,
  Link,
  Polygon,
  Side
} from "../../types";
import { isArrow, isPolygon } from "../../types";
import { getPolygonBounds } from "../../utils/utils";
import { getAnchorComment } from "../comment/helpers";

export type LinksByArrowId = Map<Id, { start?: Id; end?: Id }>;

/**
 * How to interpret the `magnet` passed to {@link LinkIndex.add}:
 * - "absolute": a fresh point in graph coordinates, e.g. from hit-testing or
 *   snapping. The default — every caller doing a live snap/link wants this.
 * - "stored": already this class's own persisted format
 *   (`arrow.properties.link[side].magnet`) — for a polygon target that's the
 *   bbox-relative fraction `add()` itself produces, for every other target
 *   type it's the same value either way. Passing "absolute" for a magnet
 *   that's actually already-relative would run a polygon's fraction through
 *   the absolute-to-relative conversion a second time and corrupt it — the
 *   case a round-tripped export/import, or re-linking on comment creation,
 *   legitimately hits.
 */
export type MagnetSource = "absolute" | "stored";

/**
 * The stored magnet of a link to `polygon` at the absolute graph point
 * `point`: its position as a 0-1 fraction of the polygon's bbox.
 */
export function toPolygonMagnet(polygon: Polygon, point: Point): Point {
  const bbox = getPolygonBounds(polygon);
  const bboxWidth = bbox[2] - bbox[0];
  const bboxHeight = bbox[3] - bbox[1];
  // Avoid division by zero
  return {
    x: bboxWidth > 0 ? (point.x - bbox[0]) / bboxWidth : 0.5,
    y: bboxHeight > 0 ? (point.y - bbox[1]) / bboxHeight : 0.5
  };
}

/**
 * Converts a serialized { x, y } magnet (ExportedLink format) to the typed
 * internal Magnet union. Called once per link in LinkIndex.add().
 * For polygons, `raw` must already be bbox-relative (the conversion from
 * absolute graph coords happens in add() before this is called).
 */
function toMagnet(raw: Point, targetType: TargetType): Magnet {
  if (targetType === TARGET_TYPES.NODE)
    return { type: "node", center: raw.x === 0 && raw.y === 0 };
  if (targetType === TARGET_TYPES.EDGE) return { type: "edge", t: raw.x };
  if (targetType === TARGET_TYPES.POLYGON)
    return { type: "polygon", rx: raw.x, ry: raw.y };
  // text, box, comment — center-relative fraction of dimension
  return { type: "box", nx: raw.x, ny: raw.y };
}

/**
 * The link registry: double-indexed bookkeeping so an arrow can be looked up
 * by its own id or by the id of whatever it's attached to (node, edge, or
 * another annotation), on either end.
 *
 * Holds no drag/commit/event-wiring logic of its own - see {@link Links}
 * for the orchestration built on top of this.
 */
export class LinkIndex {
  links: Map<Id, Link> = new Map();
  nodeToLink: Map<Id, Set<Id>> = new Map();
  edgeToLink: Map<EdgeId, Set<Id>> = new Map();
  annotationToLink: Map<Id, Set<Id>> = new Map();
  linksByArrowId: LinksByArrowId = new Map();

  private ogma: Ogma;
  private store: Store;
  private onLinkCreated?: (arrow: Arrow, link: Link) => void;
  private onUnlink?: (arrow: Arrow, link: Link) => void;

  constructor(
    ogma: Ogma,
    store: Store,
    onLinkCreated?: (arrow: Arrow, link: Link) => void,
    onUnlink?: (arrow: Arrow, link: Link) => void
  ) {
    this.onUnlink = onUnlink;
    this.ogma = ogma;
    this.store = store;
    this.onLinkCreated = onLinkCreated;
  }

  add(
    arrow: Arrow,
    side: Side,
    targetId: Id,
    targetType: TargetType,
    magnet: Point,
    magnetSource: MagnetSource = "absolute"
  ) {
    const id = getId();
    const arrowId = arrow.id;

    // For polygon annotations, convert absolute magnet to relative coordinates
    let adjustedMagnet = magnet;
    if (targetType === TARGET_TYPES.POLYGON && magnetSource === "absolute") {
      const state = this.store.getState();
      const annotation = state.getFeature(targetId);
      if (annotation && isPolygon(annotation))
        adjustedMagnet = toPolygonMagnet(annotation, magnet);
    }

    // create a link — convert the serialized Point to the typed internal Magnet
    const link: Link = {
      id,
      arrow: arrowId,
      target: targetId,
      targetType,
      magnet: toMagnet(adjustedMagnet, targetType),
      side
    };
    if (targetType === TARGET_TYPES.NODE) {
      const node = this.ogma.getNode(targetId);
      if (!node) return;
    }
    if (targetType === TARGET_TYPES.EDGE) {
      const edge = this.ogma.getEdge(targetId);
      if (!edge) return;
    }
    // cleanup existing link on that side
    this.remove(arrow, side);
    // add it to the links
    this.links.set(id, link);
    // add it to the linksByTargetId
    const map =
      targetType === TARGET_TYPES.NODE
        ? this.nodeToLink
        : targetType === TARGET_TYPES.EDGE
          ? this.edgeToLink
          : this.annotationToLink;
    if (!map.has(targetId)) map.set(targetId, new Set());
    map.get(targetId)!.add(id);

    // add it to the linksByArrowId
    if (!this.linksByArrowId.has(arrowId)) {
      this.linksByArrowId.set(arrowId, {});
    }
    this.linksByArrowId.get(arrowId)![side] = id;

    // make it serializable
    arrow.properties.link = arrow.properties.link || {};
    arrow.properties.link[side] = {
      id: targetId,
      side,
      type: targetType,
      magnet: adjustedMagnet
    };

    // Emit link event if callback is provided
    if (this.onLinkCreated) {
      this.onLinkCreated(arrow, link);
    }

    return this;
  }

  remove(arrow: Arrow | Id, side: Side) {
    const arrowId = typeof arrow === "object" ? arrow.id : arrow;
    const id = this.linksByArrowId.get(arrowId)?.[side];
    if (typeof arrow === "object") {
      delete arrow.properties.link?.[side];
    }
    if (!id) return this;
    const link = this.links.get(id);
    if (!link) return this;
    // remove the link from the links
    this.links.delete(id);
    // remove the link from the linksByTargetId
    this.nodeToLink.get(link.target)?.delete(id);
    this.edgeToLink.get(link.target as EdgeId)?.delete(id);
    this.annotationToLink.get(link.target)?.delete(id);
    // remove the link from the linksByArrowId
    const arrowLinks = this.linksByArrowId.get(arrowId);
    if (arrowLinks) {
      arrowLinks[side] = undefined;
      // Drop the entry once both sides are gone, otherwise a deleted arrow
      // leaves a ghost key that every full-map recompute iterates.
      if (!arrowLinks.start && !arrowLinks.end)
        this.linksByArrowId.delete(arrowId);
    }
    return this;
  }

  /**
   * Reacts to a store `features` change: adds/removes links for
   * arrows that were just created/deleted, and reports which existing
   * links need their arrow geometry refreshed because the annotation they
   * point at moved or resized programmatically (not via a live drag, which
   * goes through `Links.updateLinkedArrowsDuringDrag` instead).
   *
   * @returns the links whose arrows should be recomputed - empty if none.
   */
  syncFromFeatureChange(
    newFeatures: Record<string, Annotation>,
    prevFeatures: Record<string, Annotation>
  ): LinksByArrowId {
    const state = this.store.getState();
    const oldIds = new Set(Object.keys(prevFeatures));
    const newIds = Object.keys(newFeatures).filter((id) => !oldIds.has(id));
    const removedIds = Object.keys(prevFeatures).filter(
      (id) => !newFeatures[id]
    );

    // Detect programmatic position/size changes in annotations with linked arrows
    // and report those arrows so the caller can refresh them.
    const linksToRefresh: LinksByArrowId = new Map();

    newIds.forEach((id) => {
      const feature = state.getFeature(id);
      if (!feature || !isArrow(feature)) return;
      const arrow = feature as Arrow;
      if (arrow.properties.link?.start) {
        const linkData = arrow.properties.link.start;
        // Node/edge existence will be checked in add(). The magnet on
        // arrow.properties.link is always this class's own stored (already
        // bbox-relative, for polygon) format - never re-convert it.
        this.add(
          arrow,
          SIDE_START,
          linkData.id,
          linkData.type,
          linkData.magnet!,
          "stored"
        );
      }
      if (arrow.properties.link?.end) {
        const linkData = arrow.properties.link.end;
        // Node/edge existence will be checked in add(). Same as the start
        // side above - this magnet is already in stored format.
        this.add(
          arrow,
          SIDE_END,
          linkData.id,
          linkData.type,
          linkData.magnet!,
          "stored"
        );
      }
      // A freshly loaded arrow keeps its stored endpoints until something
      // recomputes them, so its endpoints may not match where its node
      // actually is. Recompute it now, as if the anchor had just been dragged.
      if (this.linksByArrowId.has(id)) {
        linksToRefresh.set(id, this.linksByArrowId.get(id)!);
      }
    });

    removedIds.forEach((id) => {
      const feature = prevFeatures[id];
      if (isArrow(feature)) {
        const arrow = feature as Arrow;
        // Remove all links associated with this arrow
        this.remove(arrow, SIDE_START);
        this.remove(arrow, SIDE_END);
      } else {
        // Remove all links associated with this annotation
        const annotationLinks = this.annotationToLink.get(id);
        if (!annotationLinks) return;
        for (const linkId of annotationLinks) {
          const link = this.links.get(linkId);
          if (!link) continue;
          const arrow = state.getFeature(link.arrow) as Arrow;
          // modify the object if passed
          if (arrow) {
            this.remove(arrow, link.side);
            // A surviving comment connector lost its annotation target.
            if (getAnchorComment(arrow, newFeatures))
              this.onUnlink?.(arrow, link);
          } else {
            // otherwise remove by id (happens when deleting the arrow from the state)
            this.remove(link.arrow, link.side);
          }
        }
      }
    });

    for (const id of oldIds) {
      const newFeature = newFeatures[id];
      if (newFeature && isArrow(newFeature))
        this.syncStoredMagnets(newFeature as Arrow, prevFeatures[id]);
      if (!newFeature || !this.annotationToLink.has(id)) continue;

      const prevFeature = prevFeatures[id];
      // Coordinates reference changes when geometry is explicitly set (position change).
      // Properties reference changes when width/height or other layout props change.
      const positionChanged =
        prevFeature.geometry.coordinates !== newFeature.geometry.coordinates;
      const sizeChanged =
        (prevFeature.properties as { width?: number; height?: number })
          .width !==
          (newFeature.properties as { width?: number; height?: number })
            .width ||
        (prevFeature.properties as { width?: number; height?: number })
          .height !==
          (newFeature.properties as { width?: number; height?: number }).height;

      if (!positionChanged && !sizeChanged) continue;

      const annotationLinks = this.annotationToLink.get(id)!;
      for (const linkId of annotationLinks) {
        const link = this.links.get(linkId);
        if (!link) continue;
        const arrowId = link.arrow;
        if (this.linksByArrowId.has(arrowId)) {
          linksToRefresh.set(arrowId, this.linksByArrowId.get(arrowId)!);
        }
      }
    }

    return linksToRefresh;
  }

  /**
   * Takes on the magnets an existing arrow's `properties.link` now stores,
   * for links still to the same target: they change without a relink when
   * the target is reshaped (a polygon's magnet is relative to its bbox, see
   * PolygonHandler), and back on undo/redo. Refreshing the arrow from a
   * stale magnet would move its end.
   */
  private syncStoredMagnets(arrow: Arrow, prev: Annotation) {
    const stored = arrow.properties.link;
    if (!stored || stored === (prev as Arrow).properties.link) return;
    const linkIds = this.linksByArrowId.get(arrow.id);
    if (!linkIds) return;
    for (const side of [SIDE_START, SIDE_END] as const) {
      const link = linkIds[side] ? this.links.get(linkIds[side]!) : undefined;
      const data = stored[side];
      if (!link || !data?.magnet) continue;
      if (data.id !== link.target || data.type !== link.targetType) continue;
      link.magnet = toMagnet(data.magnet, link.targetType);
    }
  }
}
