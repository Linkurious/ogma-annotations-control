import type { Ogma } from "@linkurious/ogma";

/**
 * A setting several parts of the library turn off for a while, in gestures
 * that can overlap and end in any order: InteractionController (a press on
 * a locked annotation) and every Handler (a drag of one of its handles).
 * The first suspension on an Ogma instance snapshots the host's setting and
 * the last one to end puts it back, so a setting the host had turned off
 * stays off, and none of them can "restore" another's override.
 */
function sharedSuspension<Saved>(
  save: (ogma: Ogma) => Saved,
  suspend: (ogma: Ogma, saved: Saved) => void,
  restore: (ogma: Ogma, saved: Saved) => void
): (ogma: Ogma) => () => void {
  const active = new WeakMap<Ogma, { count: number; saved: Saved }>();
  return (ogma) => {
    let suspension = active.get(ogma);
    if (!suspension) {
      suspension = { count: 0, saved: save(ogma) };
      active.set(ogma, suspension);
      suspend(ogma, suspension.saved);
    }
    suspension.count++;

    const owned = suspension;
    let released = false;
    // Calling it again does nothing.
    return () => {
      if (released) return;
      released = true;
      if (--owned.count > 0) return;
      active.delete(ogma);
      restore(ogma, owned.saved);
    };
  };
}

/** Turns off Ogma's panning and node dragging until the returned function
 * is called - see sharedSuspension. */
export const suspendPanAndDrag = sharedSuspension(
  (ogma) => {
    const interactions = ogma.getOptions().interactions;
    return {
      pan: interactions?.pan?.enabled ?? true,
      drag: interactions?.drag?.enabled ?? true
    };
  },
  (ogma) =>
    ogma.setOptions({
      interactions: { pan: { enabled: false }, drag: { enabled: false } }
    }),
  (ogma, saved) =>
    ogma.setOptions({
      interactions: {
        pan: { enabled: saved.pan },
        drag: { enabled: saved.drag }
      }
    })
);

/**
 * Turns off Ogma's node and edge detection until the returned function is
 * called - see sharedSuspension. While one of our own handles is dragged,
 * Ogma would otherwise keep hovering the nodes/edges under the pointer
 * (cursor, highlight). `detect.nodes/edges` turns hit-testing off outright,
 * and unlike the cursor/hover-style options it reads back through
 * getOptions(). The snapshot is a shallow copy that's written back whole,
 * so every other detect flag round-trips exactly, however a given Ogma
 * version merges nested options.
 */
export const suspendNodeDetection = sharedSuspension(
  (ogma) => ({ ...ogma.getOptions().detect }),
  (ogma, saved) =>
    ogma.setOptions({ detect: { ...saved, nodes: false, edges: false } }),
  (ogma, saved) => ogma.setOptions({ detect: saved })
);
