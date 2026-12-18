import { describe, expect, it } from "vitest";
import type { Ogma } from "@linkurious/ogma";
import { suspendPanAndDrag } from "../../src/utils/interactions";

type Interactions = { pan: { enabled: boolean }; drag: { enabled: boolean } };

function fakeOgma(pan: boolean, drag: boolean) {
  const options = {
    interactions: { pan: { enabled: pan }, drag: { enabled: drag } }
  };
  return {
    getOptions: () => options,
    setOptions: ({ interactions }: { interactions: Partial<Interactions> }) => {
      Object.assign(options.interactions, interactions);
    },
    state: () => ({
      pan: options.interactions.pan.enabled,
      drag: options.interactions.drag.enabled
    })
  };
}

describe("suspendPanAndDrag", () => {
  it("turns panning and dragging off until released, then puts back the host's settings", () => {
    const ogma = fakeOgma(true, false);
    const release = suspendPanAndDrag(ogma as unknown as Ogma);
    expect(ogma.state()).toEqual({ pan: false, drag: false });
    release();
    expect(ogma.state()).toEqual({ pan: true, drag: false });
  });

  it("restores once the last of overlapping suspensions ends, in any order", () => {
    const ogma = fakeOgma(true, true);
    const first = suspendPanAndDrag(ogma as unknown as Ogma);
    const second = suspendPanAndDrag(ogma as unknown as Ogma);
    first();
    expect(ogma.state()).toEqual({ pan: false, drag: false });
    second();
    expect(ogma.state()).toEqual({ pan: true, drag: true });
  });

  it("ignores a second release", () => {
    const ogma = fakeOgma(true, true);
    const first = suspendPanAndDrag(ogma as unknown as Ogma);
    const second = suspendPanAndDrag(ogma as unknown as Ogma);
    first();
    first();
    expect(ogma.state()).toEqual({ pan: false, drag: false });
    second();
    expect(ogma.state()).toEqual({ pan: true, drag: true });
  });
});
