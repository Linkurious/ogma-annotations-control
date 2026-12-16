import { describe, it, expect } from "vitest";
import { renderText } from "../../src/renderer/shapes/text";
import { createText } from "../../src";
import type { AnnotationState } from "../../src/store";

const state = {
  hoveredFeature: undefined,
  selectedFeatures: [],
  editingFeature: undefined,
  options: {},
  getScreenAlignedTransform: () => "matrix(1, 0, 0, 1, 0, 0)",
  getRotationTransform: () => "matrix(1, 0, 0, 1, 0, 0)"
} as unknown as AnnotationState;

const render = (content: string) => {
  const root = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  renderText(
    root as SVGElement,
    createText(0, 0, 400, 200, content),
    undefined,
    state
  );
  return root;
};

describe("rich text rendering (renderText)", () => {
  it("renders formatted runs as styled nested tspans without the markers", () => {
    const root = render("plain **bold** *it* __under__ ~~gone~~");
    const line = root.querySelector("text tspan")!;
    expect(line.textContent).toBe("plain bold it under gone");
    const [bold, italic, under, strike] = Array.from(
      line.querySelectorAll("tspan")
    );
    expect(bold.getAttribute("font-weight")).toBe("bold");
    expect(italic.getAttribute("font-style")).toBe("italic");
    expect(under.getAttribute("text-decoration")).toBe("underline");
    expect(strike.getAttribute("text-decoration")).toBe("line-through");
  });

  it("keeps formatting on the right line across line breaks", () => {
    const root = render("first line\n**second**\nthird *line*");
    const lines = Array.from(root.querySelectorAll("text > tspan"));
    expect(lines.map((l) => l.textContent)).toEqual([
      "first line",
      "second",
      "third line"
    ]);
    expect(lines[0].querySelector("tspan")).toBeNull();
    expect(lines[1].querySelector("tspan")!.textContent).toBe("second");
    expect(lines[2].querySelector("tspan")!.textContent).toBe("line");
  });

  it("leaves unformatted text untouched", () => {
    const root = render("just 2 * 3 text");
    const line = root.querySelector("text tspan")!;
    expect(line.textContent).toBe("just 2 * 3 text");
    expect(line.querySelectorAll("tspan").length).toBe(0);
  });
});

describe("rich text + links rendering", () => {
  it("keeps the anchor around a partially formatted markdown label", () => {
    const root = render("[plain **bold**](https://example.com)");
    const anchors = Array.from(root.querySelectorAll("a"));
    expect(anchors.length).toBe(2);
    expect(
      anchors.every((a) => a.getAttribute("href") === "https://example.com")
    ).toBe(true);
    expect(anchors.map((a) => a.textContent).join("")).toBe("plain bold");
    expect(anchors[1].querySelector("tspan")!.getAttribute("font-weight")).toBe(
      "bold"
    );
  });

  it("links a bare URL inside bold text", () => {
    const root = render("**go https://example.com**");
    const a = root.querySelector("a")!;
    expect(a.getAttribute("href")).toBe("https://example.com");
    expect(root.querySelector("text")!.textContent).toBe(
      "go https://example.com"
    );
  });
});
