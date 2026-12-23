// store/AnnotationStore.ts
import { Position } from "geojson";
import { temporal } from "zundo";
import { subscribeWithSelector } from "zustand/middleware";
import { createStore as createVanillaStore } from "zustand/vanilla";
import { DEFAULT_EDIT_ICON, DEFAULT_SEND_ICON } from "../constants";
import {
  getCascadeDeleteIds,
  shouldDeleteOnTargetRemoved,
  getCommentLeftOrphanedBy
} from "../handlers/comment/helpers";
import {
  Annotation,
  Comment,
  CommentTarget,
  TargetRemovedAction,
  AuthorLineStyle,
  Bounds,
  ControllerOptions,
  Id,
  isArrow,
  Point,
  DeepPartial
} from "../types";
import { getAABB } from "../utils/geom";

const rotatedRect: Bounds = [0, 0, 0, 0];

/**
 * Equality function for temporal (undo/redo) middleware
 * Performs efficient shallow equality checks on features and state
 * This is critical for performance - avoids expensive JSON.stringify
 */
export function temporalEquality(
  a: {
    features: Record<Id, Annotation>;
    drawingFeature: Id | null;
    isDragging?: boolean;
    lastChangedFeatures?: Id[];
  },
  b: {
    features: Record<Id, Annotation>;
    drawingFeature: Id | null;
    isDragging?: boolean;
    lastChangedFeatures?: Id[];
  }
): boolean {
  // Check if number of features changed
  const aKeys = Object.keys(a.features);
  const bKeys = Object.keys(b.features);
  if (aKeys.length !== bKeys.length) return false;

  // Check if feature IDs are the same
  for (const key of aKeys) {
    if (!(key in b.features)) return false;
  }

  // Check if feature references are the same (shallow equality)
  // This works because features are immutable - any change creates new object
  for (const key of aKeys) {
    const aFeature = a.features[key];
    const bFeature = b.features[key];

    const aGeometry = aFeature.geometry;
    const bGeometry = bFeature.geometry;

    if (aGeometry.coordinates !== bGeometry.coordinates) return false;

    // If references are identical, skip detailed checks (optimization)
    //if (aFeature === bFeature) continue;

    // References differ - check if actual content differs
    // properties and style shallow comparison
    if (aFeature.properties !== bFeature.properties) return false;
    if (aFeature.properties.style !== bFeature.properties.style) return false;

    // geometry shallow comparison
    if (aGeometry !== bGeometry) return false;
  }

  // Check other partialized state
  return a.drawingFeature === b.drawingFeature;
}

export interface AnnotationState {
  // Persistent state (with history)
  features: Record<Id, Annotation>;

  // Temporary state (no history)
  liveUpdates: Record<Id, Partial<Annotation>>;
  isDragging: boolean;
  hoveredFeature: Id | null;
  /** The text annotation whose full text TextPreview shows, if any. */
  previewedFeature: Id | null;
  hoveringHandle: boolean;
  hoveredHandle: -1 | number;
  selectedFeatures: Set<Id>;
  lastChangedFeatures: Id[];
  drawingFeature: Id | null;
  drawingPoints: Position[] | null;
  editingFeature: Id | null;

  // Mouse press state for drag detection
  mousePressed: boolean;
  mousePressPoint: Point | null;

  rotation: number;
  sin: number;
  cos: number;
  revRotation: number;
  revSin: number;
  revCos: number;
  zoom: number;
  invZoom: number;

  // Controller options (for accessing in handlers)
  options: {
    showSendButton: boolean;
    showEditButton: boolean;
    sendButtonIcon: string;
    editButtonIcon: string;
    commentIcon?: string | ((comment: Comment) => string | undefined);
    minArrowHeight: number;
    maxArrowHeight: number;
    detectMargin: number;
    magnetRadius: number;
    magnetHandleRadius: number;
    textPlaceholder: string;
    authorStyle?: Partial<AuthorLineStyle>;
    minReadableFontSize: number;
    isEditable: (annotation: Annotation) => boolean;
    isVisible: (annotation: Annotation) => boolean;
    canComment: (target: CommentTarget) => boolean;
    commentDeniedCursor: boolean;
    canDetach: (comment: Comment) => boolean;
    onTargetRemoved?: (comment: Comment) => TargetRemovedAction;
  };

  setOptions: (options: Partial<AnnotationState["options"]>) => void;

  // Live update actions (for dragging/resizing)
  startLiveUpdate: (ids: Id[]) => void;
  applyLiveUpdate: (id: Id, updates: Partial<Annotation>) => void;
  applyLiveUpdates: (updates: Record<Id, DeepPartial<Annotation>>) => void;
  commitLiveUpdates: (ids?: Set<Id>) => void;
  cancelLiveUpdates: () => void;
  // Drop specific ids' live overlay without committing them into `features`
  // and without touching any other id's overlay - unlike `cancelLiveUpdates`
  // (which clears everything) or `commitLiveUpdates` (which writes into
  // history). Used to snap a feature back to its already-correct committed
  // geometry once whatever was overlaying it stops applying (e.g. geo mode
  // switching off - see `LinkSync`'s geoEnabled/geoDisabled handling).
  clearLiveUpdates: (ids: Id[]) => void;

  addFeature: (feature: Annotation) => void;
  removeFeature: (id: Id) => void;

  // Immediate actions (for style/property changes)
  updateFeature: (id: Id, updates: Partial<Annotation>) => void;
  updateFeatures: (updates: Record<Id, Partial<Annotation>>) => void;
  // Batch operations
  batchUpdate: (fn: () => void) => void;

  // State management actions
  setHoveredFeature: (id: Id | null) => void;
  setSelectedFeatures: (ids: Id[]) => void;
  addToSelection: (id: Id) => void;
  removeFromSelection: (id: Id) => void;
  toggleSelection: (id: Id) => void;
  clearSelection: () => void;

  // Getters
  getFeature: (id: Id) => Annotation | undefined;
  getAllFeatures: () => Annotation[];
  getMergedFeature: (id: Id) => Annotation | undefined;
  isHovered: (id: Id) => boolean;
  isSelected: (id: Id) => boolean;
  setRotation: (rotation: number) => void;
  setZoom: (zoom: number) => void;
  getScreenAlignedTransform: (
    ox: number,
    oy: number,
    scaled: boolean
  ) => string;
  getRotationTransform: (ox: number, oy: number) => string;

  getRotatedBBox: (x0: number, y0: number, x1: number, y1: number) => Bounds;
  setDrawingPoints: (points: Position[] | null) => void;
}

export const createStore = (initialOptions?: Partial<ControllerOptions>) => {
  const store = createVanillaStore<AnnotationState>()(
    subscribeWithSelector(
      temporal(
        (set, get) => ({
          features: {},
          liveUpdates: {},
          isDragging: false,
          hoveringHandle: false,
          hoveredHandle: -1,
          hoveredFeature: null,
          previewedFeature: null,
          selectedFeatures: new Set(),
          lastChangedFeatures: [],
          drawingFeature: null,
          drawingPoints: null,
          editingFeature: null,
          mousePressed: false,
          mousePressPoint: null,
          rotation: 0,
          sin: 0,
          cos: 1,
          revRotation: 0,
          revSin: 0,
          revCos: 1,
          zoom: 1,
          invZoom: 1,

          options: {
            showSendButton: initialOptions?.showSendButton ?? true,
            sendButtonIcon: initialOptions?.sendButtonIcon ?? DEFAULT_SEND_ICON,
            showEditButton: initialOptions?.showEditButton ?? true,
            editButtonIcon: initialOptions?.editButtonIcon ?? DEFAULT_EDIT_ICON,
            commentIcon: initialOptions?.commentIcon,
            minArrowHeight: initialOptions?.minArrowHeight ?? 20,
            maxArrowHeight: initialOptions?.maxArrowHeight ?? 30,
            detectMargin: initialOptions?.detectMargin ?? 2,
            magnetRadius: initialOptions?.magnetRadius ?? 10,
            magnetHandleRadius: initialOptions?.magnetHandleRadius ?? 5,
            textPlaceholder: initialOptions?.textPlaceholder ?? "Type here",
            authorStyle: initialOptions?.authorStyle,
            minReadableFontSize: initialOptions?.minReadableFontSize ?? 2,
            isEditable: initialOptions?.isEditable ?? (() => true),
            isVisible: initialOptions?.isVisible ?? (() => true),
            canComment: initialOptions?.canComment ?? (() => true),
            commentDeniedCursor: initialOptions?.commentDeniedCursor ?? true,
            canDetach: initialOptions?.canDetach ?? (() => false),
            onTargetRemoved: initialOptions?.onTargetRemoved
          },

          setOptions: (newOptions) =>
            set((state) => ({
              options: { ...state.options, ...newOptions }
            })),

          removeFeature: (id) =>
            set((state) => {
              const feature = state.features[id];
              if (!feature) return state;

              // A feature still being drawn is exempt, or its draft could get stuck uncancelable.
              if (
                id !== state.drawingFeature &&
                !state.options.isEditable(feature)
              ) {
                // eslint-disable-next-line no-console
                console.error(`Cannot delete annotation ${id}: not editable`);
                return state;
              }

              const { features, liveUpdates } = state;

              // Comments must keep at least one arrow - block deletion of
              // the last one instead (see commentHelpers.ts).
              if (isArrow(feature)) {
                const orphanedComment = getCommentLeftOrphanedBy(features, id);
                if (orphanedComment) {
                  // eslint-disable-next-line no-console
                  console.error(
                    "Cannot delete last arrow attached to comment. Delete the comment instead."
                  );
                  // Return unchanged state to prevent deletion
                  return state;
                }
              }

              // Deleting a comment (or text) also deletes all its arrows.
              const toDelete = getCascadeDeleteIds(features, id, (comment) =>
                shouldDeleteOnTargetRemoved(state.options, comment)
              );

              // All or nothing - refuse the whole delete if the cascade reaches a non-editable annotation.
              for (const deleteId of toDelete) {
                const cascaded = features[deleteId];
                if (
                  cascaded &&
                  deleteId !== state.drawingFeature &&
                  !state.options.isEditable(cascaded)
                ) {
                  // eslint-disable-next-line no-console
                  console.error(
                    `Cannot delete annotation ${id}: cascade includes non-editable annotation ${deleteId}`
                  );
                  return state;
                }
              }

              // Create copies BEFORE any deletions to preserve history correctly
              const newFeatures = { ...features };
              const newLiveUpdates = { ...liveUpdates };

              // Delete all marked features from the copies.
              toDelete.forEach((deleteId) => {
                delete newFeatures[deleteId];
                delete newLiveUpdates[deleteId];
              });

              // Also drop deleted ids from the selection - otherwise a
              // deleted-but-still-selected id never fires `unselect`
              // (selectedFeatures unchanged), so any panel/toolbar anchored
              // to it (e.g. the Text style pill) stays on screen pointing at
              // a now-gone annotation. Compared as strings: `Id` is
              // `string | number`, and a selection made through the public
              // API isn't guaranteed to carry the same representation as
              // `toDelete` (sourced from feature records, whose keys are
              // always strings) - `Set.delete` alone would silently miss a
              // "2" vs 2 mismatch.
              const toDeleteKeys = new Set(
                Array.from(toDelete, (deleteId) => String(deleteId))
              );
              const newSelection = new Set(
                Array.from(state.selectedFeatures).filter(
                  (selectedId) => !toDeleteKeys.has(String(selectedId))
                )
              );

              return {
                features: newFeatures,
                liveUpdates: newLiveUpdates,
                selectedFeatures: newSelection
              };
            }),

          addFeature: (feature) => {
            return set((state) => ({
              features: {
                ...state.features,
                [feature.id]: feature as Annotation
              }
            }));
          },

          // Start live update - snapshot current state
          startLiveUpdate: (ids) => {
            set((state) => ({
              liveUpdates: ids.reduce(
                (acc, id) => ({
                  ...acc,
                  [id]: { ...state.features[id] }
                }),
                {}
              )
            }));
          },

          // Apply live updates - no history, super fast!
          applyLiveUpdate: (id, updates) => {
            set((state) => ({
              liveUpdates: {
                ...state.liveUpdates,
                [id]: {
                  ...state.liveUpdates[id],
                  ...updates
                } as Annotation
              }
            }));
          },

          applyLiveUpdates: (updates) => {
            set((state) => {
              const newLiveUpdates = { ...state.liveUpdates };
              for (const id in updates) {
                newLiveUpdates[id] = updates[id] as Annotation;
              }
              return { liveUpdates: newLiveUpdates };
            });
          },

          // Commit live updates - single history entry! `ids` scopes which
          // overlay entries get folded into `features` (and removed from
          // `liveUpdates`) - anything else's still-open overlay (e.g. a
          // concurrent drag, or a geo-mode overlay - see `LinkSync`) must
          // survive untouched. Omitting `ids` commits everything, same as
          // before.
          commitLiveUpdates: (ids?: Set<Id>) => {
            const { features, liveUpdates } = get();
            const updatedFeatures = { ...features };
            const changedFeatureIds: Id[] = [];

            const keys = ids
              ? Array.from(ids).filter((id) => id in liveUpdates)
              : Object.keys(liveUpdates);

            // Merge live updates into features and track changes
            keys.forEach((id) => {
              const updates = liveUpdates[id];
              if (updatedFeatures[id] && Object.keys(updates).length > 0) {
                updatedFeatures[id] = {
                  ...updatedFeatures[id],
                  ...updates
                } as Annotation;
                changedFeatureIds.push(id);
              }
            });

            // Only the ids just committed leave `liveUpdates` - anything
            // else's overlay (a different in-flight interaction) stays.
            const remainingLiveUpdates = { ...liveUpdates };
            keys.forEach((id) => delete remainingLiveUpdates[id]);

            set({
              features: updatedFeatures,
              liveUpdates: remainingLiveUpdates,
              // A scoped commit (LinkSync's debounced arrow commit, a
              // comment auto-grow finalize) never ends a drag - it can fire
              // mid-gesture (e.g. while a node is still being dragged, with
              // no annotation overlay of its own left in `liveUpdates`).
              // Only an unscoped commit, and only once nothing else is
              // still live, declares dragging over.
              isDragging:
                !ids && Object.keys(remainingLiveUpdates).length === 0
                  ? false
                  : get().isDragging,
              lastChangedFeatures: changedFeatureIds // Track which features changed
            });
          },

          cancelLiveUpdates: () =>
            set({
              liveUpdates: {},
              isDragging: false
            }),

          clearLiveUpdates: (ids) => {
            set((state) => {
              const newLiveUpdates = { ...state.liveUpdates };
              for (const id of ids) delete newLiveUpdates[id];
              return { liveUpdates: newLiveUpdates };
            });
          },

          // Regular update - creates history entry
          updateFeature: (id, updates) =>
            set((state) => {
              const feature = state.features[id];
              if (
                feature &&
                id !== state.drawingFeature &&
                !state.options.isEditable(feature)
              ) {
                // eslint-disable-next-line no-console
                console.error(`Cannot update annotation ${id}: not editable`);
                return state;
              }

              const merged = {
                ...state.features[id],
                ...updates
              } as Annotation;

              // Clear any stale liveUpdates for this feature
              const newLiveUpdates = { ...state.liveUpdates };
              delete newLiveUpdates[id];

              return {
                features: {
                  ...state.features,
                  [id]: merged
                },
                liveUpdates: newLiveUpdates
              };
            }),

          // Batch update, single history entry - each id is independent here, so skip non-editable ones rather than refusing the whole batch.
          updateFeatures: (updates) =>
            set((state) => {
              const newFeatures = { ...state.features };
              Object.entries(updates).forEach(([id, update]) => {
                const feature = newFeatures[id];
                if (!feature) return;
                if (
                  id !== state.drawingFeature &&
                  !state.options.isEditable(feature)
                )
                  return;
                newFeatures[id] = {
                  ...feature,
                  ...update
                } as Annotation;
              });
              return { features: newFeatures };
            }),

          // Batch wrapper - pauses history
          batchUpdate: (fn) => {
            const temporal = store.temporal.getState();
            temporal.pause();
            fn();
            temporal.resume();
          },

          // Getters
          getFeature: (id) => get().features[id],

          getMergedFeature: (id) => {
            const feature = get().features[id];
            const liveUpdate = get().liveUpdates[id];
            if (!feature) return undefined;
            return (
              liveUpdate ? { ...feature, ...liveUpdate } : feature
            ) as Annotation;
          },

          getAllFeatures: () => {
            const { features, liveUpdates } = get();
            return Object.entries(features).map(([id, feature]) => {
              const update = liveUpdates[id];
              return (
                update ? { ...feature, ...update } : feature
              ) as Annotation;
            });
          },

          // State management actions
          setHoveredFeature: (id) => set({ hoveredFeature: id }),

          setSelectedFeatures: (ids) => set({ selectedFeatures: new Set(ids) }),

          addToSelection: (id) => {
            const { selectedFeatures } = get();
            const newSelection = new Set(selectedFeatures);
            newSelection.add(id);
            set({ selectedFeatures: newSelection });
          },

          removeFromSelection: (id) => {
            const { selectedFeatures } = get();
            const newSelection = new Set(selectedFeatures);
            newSelection.delete(id);
            set({ selectedFeatures: newSelection });
          },

          toggleSelection: (id) => {
            const { selectedFeatures } = get();
            const newSelection = new Set(selectedFeatures);
            if (newSelection.has(id)) newSelection.delete(id);
            else newSelection.add(id);
            set({ selectedFeatures: newSelection });
          },

          clearSelection: () => set({ selectedFeatures: new Set() }),

          // State getters
          isHovered: (id) => get().hoveredFeature === id,

          isSelected: (id) => get().selectedFeatures.has(id),

          setRotation: (rotation: number) => {
            set({
              rotation,
              sin: Math.sin(rotation),
              cos: Math.cos(rotation),
              revRotation: -rotation,
              revSin: Math.sin(-rotation),
              revCos: Math.cos(-rotation)
            });
            // Don't trigger history for camera changes
          },

          setZoom: (zoom: number) => {
            set({
              zoom,
              invZoom: 1 / zoom
            });
          },

          getScreenAlignedTransform(ox, oy, scaled = true) {
            const sin = this.revSin;
            const cos = this.revCos;
            const x = ox * cos - oy * sin;
            const y = ox * sin + oy * cos;

            // scale it around its center
            const scale = scaled ? 1 : this.invZoom;

            return `matrix(${scale}, 0, 0, ${scale}, ${x}, ${y})`;
          },

          getRotationTransform(ox, oy) {
            const sin = this.revSin;
            const cos = this.revCos;
            const tx = ox * cos - oy * sin;
            const ty = ox * sin + oy * cos;
            return `matrix(${cos}, ${sin}, ${-sin}, ${cos}, ${-tx}, ${-ty})`;
          },

          getRotatedBBox(x0, y0, x1, y1) {
            const rabb = getAABB(
              x0,
              y0,
              x1 - x0,
              y1 - y0,
              this.sin,
              this.cos,
              x0 + (x1 - x0) / 2,
              y0 + (y1 - y0) / 2,
              rotatedRect
            );
            return rabb;
          },

          setDrawingPoints: (points: Position[] | null) =>
            set({ drawingPoints: points })
        }),
        {
          limit: 250,
          partialize: (state) => ({
            drawingFeature: state.drawingFeature,
            isDragging: state.isDragging,
            features: state.features, // Only track features, not liveUpdates!
            lastChangedFeatures: state.lastChangedFeatures
          }),
          equality: temporalEquality,

          handleSet: (handleSet) => (state) => {
            if ((state as AnnotationState).drawingFeature !== null) return;
            handleSet(state);
          }
        }
      )
    )
  );
  return store;
};

//export const { undo, redo, clear: clearHistory } = store.temporal.getState();

export type Store = ReturnType<typeof createStore>;
