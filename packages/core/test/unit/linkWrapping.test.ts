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

const URL = "https://example.com/" + "a-very-long-path-segment/".repeat(6);

function render(content: string, width: number, height: number) {
  const root = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  renderText(
    root as SVGElement,
    createText(0, 0, width, height, content),
    undefined,
    state
  );
  return root;
}

// Regression tests for links whose text is cut by wrapping or truncation:
// the anchor must keep the *full* target and cover every line it spans.
describe("links split across lines or truncated", () => {
  it("styles and links every line of a wrapped URL with the full href", () => {
    const root = render(URL, 120, 400);
    const lines = root.querySelectorAll("text > tspan");
    expect(lines.length).toBeGreaterThan(1);
    const anchors = Array.from(root.querySelectorAll("a"));
    expect(anchors.length).toBe(lines.length);
    expect(anchors.every((a) => a.getAttribute("href") === URL)).toBe(true);
    expect(anchors.map((a) => a.textContent).join("")).toBe(URL);
  });

  it("keeps the full href when the URL is cut by truncation", () => {
    const root = render(URL, 120, 40);
    const anchors = Array.from(root.querySelectorAll("a"));
    expect(anchors.length).toBeGreaterThan(0);
    expect(anchors.every((a) => a.getAttribute("href") === URL)).toBe(true);
    const shown = anchors.map((a) => a.textContent).join("");
    expect(shown.length).toBeLessThan(URL.length);
    // The ellipsis is plain text, never part of the link target.
    expect(root.querySelector("text")!.textContent!.endsWith("…")).toBe(true);
    expect(anchors.some((a) => a.getAttribute("href")!.includes("…"))).toBe(
      false
    );
  });

  it("keeps the alias target when a markdown label wraps", () => {
    const label = "an-extremely-long-unbreakable-label-" + "x".repeat(60);
    const root = render(`[${label}](https://target.com/page)`, 120, 400);
    const anchors = Array.from(root.querySelectorAll("a"));
    expect(anchors.length).toBeGreaterThan(1);
    expect(
      anchors.every((a) => a.getAttribute("href") === "https://target.com/page")
    ).toBe(true);
    expect(anchors.map((a) => a.textContent).join("")).toBe(label);
  });

  it("does not link the same text appearing outside the markdown link", () => {
    const root = render("docs and [docs](https://target.com)", 400, 100);
    const anchors = Array.from(root.querySelectorAll("a"));
    expect(anchors.length).toBe(1);
    expect(anchors[0].getAttribute("href")).toBe("https://target.com");
  });
});

describe("hovering a link split across lines", () => {
  it("highlights every piece of the link, and only that link", () => {
    const root = render(`${URL} and https://other.com`, 120, 400);
    const anchors = Array.from(root.querySelectorAll("a"));
    const mine = anchors.filter((a) => a.getAttribute("href") === URL);
    const other = anchors.filter((a) => a.getAttribute("href") !== URL);
    expect(mine.length).toBeGreaterThan(1);
    const over = new MouseEvent("mouseover", { bubbles: true });
    mine[0].dispatchEvent(over);
    expect(
      mine.every((a) => a.classList.contains("ogma-annotation-link-hover"))
    ).toBe(true);
    expect(
      other.some((a) => a.classList.contains("ogma-annotation-link-hover"))
    ).toBe(false);
    mine[0].dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
    expect(
      mine.some((a) => a.classList.contains("ogma-annotation-link-hover"))
    ).toBe(false);
  });
});

describe("bare URLs next to markdown links", () => {
  it("still links a bare URL after a markdown link whose label is a URL", () => {
    const root = render(
      "[https://label.com](https://target.com),https://other.com",
      400,
      100
    );
    const anchors = Array.from(root.querySelectorAll("a"));
    expect(anchors.map((a) => [a.textContent, a.getAttribute("href")])).toEqual(
      [
        ["https://label.com", "https://target.com"],
        ["https://other.com", "https://other.com"]
      ]
    );
  });

  it("links a bare URL right before a markdown link", () => {
    const root = render("https://one.com[two](https://target.com)", 400, 100);
    const hrefs = Array.from(root.querySelectorAll("a")).map((a) =>
      a.getAttribute("href")
    );
    expect(hrefs).toEqual(["https://one.com", "https://target.com"]);
  });
});

describe("many links", () => {
  it("renders link-heavy notes with a distinct group per link", () => {
    const content = Array.from(
      { length: 300 },
      (_, i) => `https://example.com/${i}`
    ).join("\n");
    const t0 = performance.now();
    const root = render(content, 300, 100000);
    expect(performance.now() - t0).toBeLessThan(2000);
    const anchors = Array.from(root.querySelectorAll("a"));
    expect(anchors.length).toBe(300);
    expect(
      new Set(anchors.map((a) => a.getAttribute("data-link-group"))).size
    ).toBe(300);
  });
});
