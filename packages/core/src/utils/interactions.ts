import type { Ogma } from "@linkurious/ogma";

type Suspension = { count: number; pan: boolean; drag: boolean };

// One per Ogma instance, shared by everything that suspends its panning and
// node dragging: InteractionController (a press on a locked annotation) and
// every Handler (a drag of one of its handles) can overlap in one gesture,
// and they end in no fixed order.
const suspensions = new WeakMap<Ogma, Suspension>();

/**
 * Turns off Ogma's panning and node dragging until the returned function is
 * called. Overlapping suspensions share one snapshot of the host's
 * settings, put back when the last one ends - so they end in any order, and
 * settings the host had turned off stay off. Calling the returned function
 * again does nothing.
 */
export function suspendPanAndDrag(ogma: Ogma): () => void {
  let suspension = suspensions.get(ogma);
  if (!suspension) {
    const interactions = ogma.getOptions().interactions;
    suspension = {
      count: 0,
      pan: interactions?.pan?.enabled ?? true,
      drag: interactions?.drag?.enabled ?? true
    };
    suspensions.set(ogma, suspension);
    ogma.setOptions({
      interactions: { pan: { enabled: false }, drag: { enabled: false } }
    });
  }
  suspension.count++;

  const owned = suspension;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--owned.count > 0) return;
    suspensions.delete(ogma);
    ogma.setOptions({
      interactions: {
        pan: { enabled: owned.pan },
        drag: { enabled: owned.drag }
      }
    });
  };
}
