import type { EdgeId, Ogma, Point } from "@linkurious/ogma";
import { Snapping, type Snap } from "../snapping";
import { getRigidFollowComment, translateComment } from "../comment/follow";
import { LinkGeometry } from "./geometry";
import {
  LinkIndex,
  toPolygonMagnet,
  type LinksByArrowId,
  type MagnetSource
} from "./registry";
import {
  locateOnPolygonOutline,
  pointOnPolygonOutline,
  type OutlinePosition
} from "../snapping/polygon";
import { LinkSync } from "./sync";
import { SIDE_START, TARGET_TYPES } from "../../constants";
import { Store } from "../../store";
import type {
  Arrow,
  Id,
  TargetType,
  Link,
  Side,
  Text,
  Annotation,
  DeepPartial,
  Comment,
  Polygon
} from "../../types";
import { isPolygon } from "../../types";
import { getPolygonBounds, updateBbox } from "../../utils/utils";
import { add } from "../../utils/vec";

export type { MagnetSource } from "./registry";

/** See {@link Links.capturePolygonAnchors}. Keyed by link id. */
export type PolygonAnchors = Map<
  Id,
  { point: Point; onOutline: OutlinePosition | null }
>;

/**
 * Orchestrates linking between annotation arrows and the things they attach
 * to (nodes, edges, or other annotations). Composes three collaborators
 * rather than owning everything itself:
 * - {@link LinkIndex}: the link registry (add/remove/lookup)
 * - {@link LinkGeometry}: snap-point math for node/edge/box/polygon targets
 * - {@link LinkSync}: reacts to Ogma node/edge/zoom changes and schedules commits
 *
 * `Links` itself owns the interactive-drag cascade
 * ({@link updateLinkedArrowsDuringDrag}, {@link followPolygonReshape})
 * and wires the registry to store `features` changes - the two concerns
 * that need direct access to more than one collaborator at once.
 *
 * An arrow can be connected to a text or to a node. It supports double
 * indexing so that you could get the arrow by the id of the text or the id
 * of the node or by the id of the arrow id itself. A node or text can be
 * connected to multiple arrows. An arrow can be connected to only one node
 * or text, but on both ends.
 */
export class Links {
  private registry: LinkIndex;
  private geometry: LinkGeometry;
  private sync: LinkSync;
  private store: Store;
  private updatedItems = new Set<Id>();

  constructor(
    ogma: Ogma,
    // No longer used: kept so the constructor's signature doesn't change.
    _snapping: Snapping,
    store: Store,
    onLinkCreated?: (arrow: Arrow, link: Link) => void,
    onUnlink?: (arrow: Arrow, link: Link) => void
  ) {
    this.store = store;
    this.registry = new LinkIndex(ogma, store, onLinkCreated, onUnlink);
    this.geometry = new LinkGeometry(ogma, store);
    this.sync = new LinkSync(
      ogma,
      store,
      this.registry,
      this.geometry,
      this.updatedItems,
      onUnlink
    );

    this.store.subscribe((state) => state.features, this.onAddArrow);
  }

  /** Point on an edge at parameter `t` (0 = source, 1 = target). */
  public getEdgePoint(edgeId: EdgeId, t: number): Point {
    return this.geometry.getEdgeSnapPoint(edgeId, t, true);
  }

  /**
   * Called by handlers during drag operations to update linked arrows.
   *
   * Translates every arrow linked to `annotationId` by `displacement`. When
   * an arrow's *other* end is a comment in "rigid" mode, that comment (and
   * everything else attached to it) is cascaded through the same
   * displacement.
   *
   * `displacement` is always the *total* offset from the start of the drag
   * (matching the convention every caller already uses), and every read
   * here goes through the committed feature plus whatever this same call
   * has already staged — never the store's own `liveUpdates` bucket, which
   * can still hold a *previous* drag frame's stale values. Reading that
   * would compound frame over frame instead of recomputing the absolute
   * position each time.
   */
  public updateLinkedArrowsDuringDrag(
    annotationId: Id,
    displacement: Point,
    liveUpdates?: Record<Id, DeepPartial<Annotation>>
  ) {
    // Batch internally even when the caller wants immediate application, so
    // the rigid-comment cascade below can see updates staged earlier in the
    // very same call instead of clobbering them.
    const batched = liveUpdates ?? {};
    this._collectLinkedArrowUpdates(
      annotationId,
      displacement,
      batched,
      new Set()
    );
    if (!liveUpdates) this.store.getState().applyLiveUpdates(batched);
  }

  /**
   * Recursive worker for {@link updateLinkedArrowsDuringDrag}. `visited`
   * bounds the recursion so a link graph can't cause it to revisit an
   * annotation it already moved.
   */
  private _collectLinkedArrowUpdates(
    annotationId: Id,
    displacement: Point,
    liveUpdates: Record<Id, DeepPartial<Annotation>>,
    visited: Set<Id>
  ) {
    if (visited.has(annotationId)) return;
    visited.add(annotationId);

    const state = this.store.getState();
    const annotation = state.getFeature(annotationId) as Text;
    if (!annotation) return;

    const links = this.registry.annotationToLink.get(annotationId);

    if (!links) return;

    const rigidComments = new Set<Id>();

    for (const linkId of links) {
      const link = this.registry.links.get(linkId);
      if (!link) continue;

      const committedArrow = state.getFeature(link.arrow) as Arrow;
      if (!committedArrow) continue;
      // An earlier link in this same cascade (e.g. this arrow's other end,
      // processed via the rigid-comment recursion below) may have already
      // staged a live update for this arrow — build on top of that instead
      // of the committed geometry, or we'd clobber it back to its pre-drag
      // position.
      const staged = liveUpdates[link.arrow] as Partial<Arrow> | undefined;
      const baseCoordinates = (staged?.geometry?.coordinates ??
        committedArrow.geometry.coordinates) as number[][];
      const sideIndex = link.side === SIDE_START ? 0 : 1;
      const currentEndPoint = {
        x: baseCoordinates[sideIndex][0],
        y: baseCoordinates[sideIndex][1]
      };
      const newEndPoint = add(currentEndPoint, displacement);

      // Stage the update for the arrow
      const updatedGeometry = {
        ...committedArrow.geometry,
        coordinates: baseCoordinates.map((coord, idx) => {
          if (idx === sideIndex) return [newEndPoint.x, newEndPoint.y];
          return [...coord];
        })
      };
      liveUpdates[link.arrow] = {
        geometry: updatedGeometry
      } as Partial<Arrow>;
      this.updatedItems.add(link.arrow);

      // Rigid-follow: if this arrow's *other* end is a comment in "rigid"
      // mode, it should translate along with `annotationId` too, instead of
      // being left behind to stretch elastically.
      const rigidComment = getRigidFollowComment(
        this.registry.links,
        this.registry.linksByArrowId,
        this.store,
        link.arrow,
        link
      );
      if (rigidComment && !visited.has(rigidComment.id))
        rigidComments.add(rigidComment.id);
    }

    for (const commentId of rigidComments) {
      const comment = state.getFeature(commentId) as Comment | undefined;
      if (!comment) continue;
      translateComment(comment, displacement, liveUpdates, this.updatedItems);

      // Cascade: move every other arrow attached to this comment too (and,
      // transitively, anything rigidly attached beyond that).
      this._collectLinkedArrowUpdates(
        commentId,
        displacement,
        liveUpdates,
        visited
      );
    }
  }

  /**
   * Where the arrows linked to `polygon` are attached, for
   * {@link followPolygonReshape}: each end's point, and its place on the
   * polygon's drawn outline if it lies on it.
   */
  public capturePolygonAnchors(polygon: Polygon): PolygonAnchors {
    const state = this.store.getState();
    const anchors: PolygonAnchors = new Map();
    const bbox = getPolygonBounds(polygon);
    const tolerance = 1e-6 * Math.max(1, bbox[2] - bbox[0], bbox[3] - bbox[1]);
    for (const linkId of this.registry.annotationToLink.get(polygon.id) ?? []) {
      const link = this.registry.links.get(linkId);
      const arrow = link && (state.getMergedFeature(link.arrow) as Arrow);
      if (!arrow) continue;
      const [x, y] =
        arrow.geometry.coordinates[link.side === SIDE_START ? 0 : 1];
      const point = { x, y };
      anchors.set(linkId, {
        point,
        onOutline: locateOnPolygonOutline(point, polygon, tolerance)
      });
    }
    return anchors;
  }

  /**
   * Keeps the arrows linked to a polygon attached where they were while it
   * is reshaped (`polygon` is its new shape; `anchors` were captured before):
   * an end on the outline stays at the same place along its curve segment,
   * so only ends next to a moved vertex move; any other end stays put. Their
   * stored magnets, relative to the polygon's bbox, are updated to match, or
   * the next refresh would move every end the bbox change shifts.
   */
  public followPolygonReshape(polygon: Polygon, anchors: PolygonAnchors) {
    const state = this.store.getState();
    // Built from the committed features, like updateLinkedArrowsDuringDrag:
    // every frame recomputes from the drag's start.
    const updates: Record<Id, DeepPartial<Annotation>> = {};
    const rigid: { comment: Comment; delta: Point }[] = [];
    for (const [linkId, anchor] of anchors) {
      const link = this.registry.links.get(linkId);
      if (!link || link.target !== polygon.id) continue;
      const arrow =
        (updates[link.arrow] as Arrow | undefined) ??
        (state.getFeature(link.arrow) as Arrow | undefined);
      const stored = arrow?.properties.link?.[link.side];
      if (!arrow || !stored) continue;
      const point =
        (anchor.onOutline &&
          pointOnPolygonOutline(polygon, anchor.onOutline)) ||
        anchor.point;
      const index = link.side === SIDE_START ? 0 : 1;
      const updated = {
        ...arrow,
        properties: {
          ...arrow.properties,
          link: {
            ...arrow.properties.link,
            [link.side]: { ...stored, magnet: toPolygonMagnet(polygon, point) }
          }
        },
        geometry: {
          ...arrow.geometry,
          coordinates: arrow.geometry.coordinates.map((coord, i) =>
            i === index ? [point.x, point.y] : [...coord]
          )
        }
      } as Arrow;
      updateBbox(updated);
      updates[arrow.id] = updated;
      this.updatedItems.add(arrow.id);

      // A rigid comment on the arrow's other end moves with this end, as
      // when its target is dragged (see updateLinkedArrowsDuringDrag).
      const delta = {
        x: point.x - anchor.point.x,
        y: point.y - anchor.point.y
      };
      const comment = getRigidFollowComment(
        this.registry.links,
        this.registry.linksByArrowId,
        this.store,
        arrow.id,
        link
      );
      // Staged even when it's back where it started: an earlier frame of
      // this drag may have moved it, and that overlay would stay otherwise.
      if (comment) rigid.push({ comment, delta });
    }
    const reshaped = new Map(
      Object.keys(updates).map((id) => [id, updates[id] as Arrow])
    );
    const visited = new Set<Id>([polygon.id]);
    for (const { comment, delta } of rigid) {
      if (visited.has(comment.id)) continue;
      translateComment(comment, delta, updates, this.updatedItems);
      // Its arrows (this one's comment end included) move with it.
      this._collectLinkedArrowUpdates(comment.id, delta, updates, visited);
    }
    // That cascade stages only an arrow's geometry, built on the staged one:
    // keep the updated magnets staged above.
    for (const [id, arrow] of reshaped) {
      const geometry = (updates[id] as Arrow).geometry;
      if (geometry === arrow.geometry) continue;
      const merged = { ...arrow, geometry } as Arrow;
      updateBbox(merged);
      updates[id] = merged;
    }
    state.applyLiveUpdates(updates);
  }

  /**
   * The magnet to store in an arrow's `properties.link` for `snap`:
   * `snap.magnet` is an absolute point, a polygon link's stored magnet is
   * relative to the polygon's bbox (see LinkIndex.add).
   */
  public storedMagnet(snap: Snap): Point {
    if (snap.type !== TARGET_TYPES.POLYGON) return snap.magnet;
    const polygon = this.store.getState().getMergedFeature(snap.id);
    return polygon && isPolygon(polygon)
      ? toPolygonMagnet(polygon, snap.magnet)
      : snap.magnet;
  }

  public add(
    arrow: Arrow,
    side: Side,
    targetId: Id,
    targetType: TargetType,
    magnet: Point,
    magnetSource: MagnetSource = "absolute"
  ): this | undefined {
    const result = this.registry.add(
      arrow,
      side,
      targetId,
      targetType,
      magnet,
      magnetSource
    );
    return result ? this : undefined;
  }

  public remove(arrow: Arrow | Id, side: Side) {
    this.registry.remove(arrow, side);
    return this;
  }

  /** Re-syncs fixedSize-linked arrows after a zoom/rotation change. */
  public refresh = () => this.sync.refresh();

  /**
   * Recompute and commit arrow positions for the given links (or every
   * known link, by default). Used when annotations move programmatically.
   */
  public update(linksByArrowId?: LinksByArrowId) {
    this.sync.update(linksByArrowId);
  }

  private onAddArrow = (
    newFeatures: Record<string, Annotation>,
    prevFeatures: Record<string, Annotation>
  ) => {
    const linksToRefresh = this.registry.syncFromFeatureChange(
      newFeatures,
      prevFeatures
    );
    if (linksToRefresh.size > 0) this.sync.updateAndCommitSync(linksToRefresh);
  };

  public destroy() {
    this.sync.destroy();
  }
}
