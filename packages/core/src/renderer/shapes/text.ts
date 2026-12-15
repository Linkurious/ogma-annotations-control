import { prepareWithSegments, layoutWithLines } from "@chenglou/pretext";
import { renderBox } from "./box";
import { TEXT_LINE_HEIGHT } from "../../constants";
import { AnnotationState } from "../../store";
import { AuthorLineStyle, Box, Text, defaultTextStyle } from "../../types";
import {
  brighten,
  createSVGElement,
  getBoxCenter,
  getEffectiveFontSize,
  getTextSize
} from "../../utils/utils";
import {
  createMarkdownLinkPattern,
  createUrlPattern,
  ANNOTATION_LINK_CLASS
} from "../../utils/rendering";

/**
 * Compiled once and reused, rather than recompiled on every `drawContent`
 * call (or, worse, on every visual line) - every exec loop below runs
 * synchronously to exhaustion before returning, and drawContent never
 * re-enters itself mid-loop, so sharing one instance per pattern is safe.
 * `createMarkdownLinkPattern()`/`createUrlPattern()` from utils/rendering.ts
 * still hand out a guaranteed-fresh instance where that actually matters
 * (e.g. comment.ts's `.replace()` calls, or concurrent/interleaved use) -
 * this file's usage doesn't need that guarantee, just a lastIndex reset
 * before each use.
 */
const cachedMarkdownLinkPattern = createMarkdownLinkPattern();
const cachedUrlPattern = createUrlPattern();

export function renderText(
  root: SVGElement,
  annotation: Text,
  cachedElement: SVGGElement | undefined,
  state: AnnotationState,
  isExporting = false
) {
  const { width, height } = getTextSize(annotation);

  const {
    color = defaultTextStyle.color,
    strokeColor = defaultTextStyle.strokeColor,
    strokeWidth = defaultTextStyle.strokeWidth,
    strokeType = defaultTextStyle.strokeType,
    background = defaultTextStyle.background,
    borderRadius = defaultTextStyle.borderRadius,
    fixedSize = defaultTextStyle.fixedSize
  } = annotation.properties.style || defaultTextStyle;

  const g = renderBox(root, annotation as unknown as Box, cachedElement, state);
  g.setAttribute("data-annotation-type", annotation.properties.type);
  g.classList.add("annotation-text");
  g.setAttribute("fill", `${color}`);

  let child = g.firstChild;
  while (child) {
    const next = child.nextSibling;
    if (child.nodeType === 1 && (child as Element).tagName !== "rect") {
      g.removeChild(child);
    }
    child = next;
  }
  // rect is used for background and stroke
  let rect = g.firstChild as SVGRectElement;
  if (!rect) {
    rect = createSVGElement<SVGRectElement>("rect");
    g.appendChild(rect);
  }

  // we use the center of the box as the rotation point
  const x = -width / 2;
  const y = -height / 2;

  if (borderRadius) {
    rect.setAttribute("rx", `${borderRadius}`);
    rect.setAttribute("ry", `${borderRadius}`);
  }

  if (strokeType && strokeType !== "none") {
    rect.setAttribute("stroke", strokeColor || "black");
    rect.setAttribute("stroke-width", `${strokeWidth}`);
    if (strokeType === "dashed") rect.setAttribute("stroke-dasharray", `5,5`);
  }

  if (background && background.length) {
    if (state.hoveredFeature === annotation.id) {
      rect.setAttribute("fill", brighten(background));
    } else {
      rect.setAttribute("fill", background);
    }
  }

  rect.setAttribute("width", `${width}`);
  rect.setAttribute("height", `${height}`);
  const position = getBoxCenter(annotation);
  rect.setAttribute("x", `${x}`);
  rect.setAttribute("y", `${y}`);

  drawContent(annotation, g, x, y, state, isExporting);

  // get the SVG transform matrix to rotate the box around its center:
  // When fixedSize is true, apply invZoom to maintain constant screen size
  g.setAttribute(
    "transform",
    state.getScreenAlignedTransform(position.x, position.y, !fixedSize)
  );
  root.appendChild(g);
  return g;
}

let _measureCtx: CanvasRenderingContext2D | null = null;
const _baselineCache = new Map<string, number>();

/**
 * dy for the first SVG tspan so the baseline matches exactly where CSS puts it.
 *
 * Primary: inject a 1×1 inline-block with vertical-align:baseline into a
 * font-styled div. The block's bottom edge lands on the CSS alphabetic
 * baseline, so (probeBottom - outerTop) is the exact firstLineDy we need.
 * This beats any Canvas metric because it uses the browser's own layout engine.
 *
 * Fallback (jsdom / SSR): canvas fontBoundingBox metrics.
 */
function firstLineDy(fontString: string, lineHeight: number): number {
  const key = `${fontString}|${lineHeight}`;
  const cached = _baselineCache.get(key);
  if (cached != null) return cached;

  try {
    const outer = document.createElement("div");
    const probe = document.createElement("span");
    outer.style.cssText = `font:${fontString};line-height:${lineHeight}px;position:fixed;left:-9999px;top:0;margin:0;padding:0;visibility:hidden;`;
    probe.style.cssText =
      "display:inline-block;width:1px;height:1px;vertical-align:baseline;";
    outer.appendChild(probe);
    document.body.appendChild(outer);
    const dy =
      probe.getBoundingClientRect().bottom - outer.getBoundingClientRect().top;
    document.body.removeChild(outer);
    if (dy > 0 && dy <= lineHeight) {
      _baselineCache.set(key, dy);
      return dy;
    }
  } catch {
    /* non-browser env */
  }

  // Canvas fallback
  try {
    if (!_measureCtx)
      _measureCtx = document.createElement("canvas").getContext("2d");
    if (_measureCtx) {
      _measureCtx.font = fontString;
      const m = _measureCtx.measureText("M") as TextMetrics & {
        fontBoundingBoxAscent?: number;
        fontBoundingBoxDescent?: number;
      };
      const a = m.fontBoundingBoxAscent,
        d = m.fontBoundingBoxDescent;
      if (a != null && d != null)
        return Math.max(0, (lineHeight - a - d) / 2) + a;
    }
  } catch {
    /* ignore */
  }

  return lineHeight;
}

/** Built-in fallback for the author line when neither the annotation's own
 * `style.authorStyle` nor the global `ControllerOptions.authorStyle` sets a
 * field. Smaller, muted, and bold-off relative to the content so it reads
 * as a signature line rather than a second paragraph. */
export const DEFAULT_AUTHOR_STYLE: Required<AuthorLineStyle> = {
  font: "sans-serif",
  fontSize: 12,
  color: "#8a8a8a",
  fontWeight: "normal"
};

/** Resolves the author line's effective style, field by field: per-annotation
 * override wins, then the editor-wide default, then the built-in fallback -
 * so a host that sets only a global `color` still gets the built-in
 * `fontSize` rather than losing it to a whole-object fallback. */
function resolveAuthorStyle(
  perAnnotation: Partial<AuthorLineStyle> | undefined,
  global: Partial<AuthorLineStyle> | undefined
): Required<AuthorLineStyle> {
  return {
    font: perAnnotation?.font ?? global?.font ?? DEFAULT_AUTHOR_STYLE.font,
    fontSize:
      perAnnotation?.fontSize ??
      global?.fontSize ??
      DEFAULT_AUTHOR_STYLE.fontSize,
    color: perAnnotation?.color ?? global?.color ?? DEFAULT_AUTHOR_STYLE.color,
    fontWeight:
      perAnnotation?.fontWeight ??
      global?.fontWeight ??
      DEFAULT_AUTHOR_STYLE.fontWeight
  };
}

// px, graph-space, between content and author line - only used to cap
// content wrapping height (drawContent's own local `authorReserved`
// below), never to place the author line itself.
const AUTHOR_GAP = 4;

/** Space kept free below the content block: just `padding` normally, or -
 * with an author line (`authorSpan` = getAuthorReservedHeight, which already
 * includes `padding`) - the author line's span plus AUTHOR_GAP above it. */
function contentBottomReserve(padding: number, authorSpan: number): number {
  return authorSpan > 0 ? authorSpan + AUTHOR_GAP : padding;
}

/** Vertical span (graph units, or screen px for `fixedSize` text), measured
 * up from the box's *bottom edge*, that the author line occupies when
 * shown - 0 when `style.showAuthor` is off, there's no author text, or the
 * author line would render below `minReadableFontSize`. Matches
 * drawContent's own `authorTop = y + height - padding - authorLineHeight`
 * below exactly (padding + authorLineHeight from the bottom edge - NOT
 * `AUTHOR_GAP`, which is a separate, content-wrap-only buffer that never
 * factors into the author line's actual position). Exported so TextArea's
 * edit-mode overlay (see textArea.ts getSize()) can stop its bottom edge
 * exactly at the author line's top and leave it visible underneath while
 * editing, instead of covering it. */
export function getAuthorReservedHeight(
  annotation: Text,
  state?: AnnotationState,
  isExporting = false
): number {
  const authorText = annotation.properties.author?.trim();
  if (annotation.properties.style?.showAuthor !== true || !authorText) return 0;

  const { fixedSize = defaultTextStyle.fixedSize, padding = 0 } =
    annotation.properties.style || {};
  const resolvedAuthorStyle = resolveAuthorStyle(
    annotation.properties.style?.authorStyle,
    state?.options?.authorStyle
  );
  const authorFontSize = getEffectiveFontSize(
    resolvedAuthorStyle.fontSize,
    undefined
  );

  const zoomScale = fixedSize ? 1 : (state?.zoom ?? 1);
  const minReadableFontSize = state?.options?.minReadableFontSize ?? 0;
  const canSkipForSize = !isExporting && minReadableFontSize > 0;
  const authorTooSmall =
    canSkipForSize && authorFontSize * zoomScale < minReadableFontSize;
  if (authorTooSmall) return 0;

  return padding + authorFontSize * TEXT_LINE_HEIGHT;
}

/** A clickable range of the text handed to pretext's layout: `[start,
 * end)` are offsets into that text, `href` is the *full* target. Ranges
 * are computed once on the whole text - not per wrapped line - so a link
 * that wraps onto several lines, or is cut by truncation, still points at
 * its complete URL and is styled on every line it covers. */
interface LinkRange {
  start: number;
  end: number;
  href: string;
  /** Markdown link label: its glue characters are shown as plain spaces. */
  glued: boolean;
}

/**
 * Finds every markdown-style `[label](url)` link in `text` and replaces it
 * with just its label - *before* word-wrap/truncation ever runs, not after.
 * A label can contain spaces, and pretext's line-breaking treats spaces as
 * break points; matching links back out of already-wrapped text (one
 * regex pass per visual line) would then find a label split across two
 * lines exactly as often as a real multi-word label wraps, which is often.
 *
 * A label's internal spaces are replaced with U+00A0 (a non-breaking
 * "glue" character to pretext's line-breaker - see its `analysis.ts`) so
 * the whole label is carried through wrapping as a single unit: it either
 * fits on the current line whole or moves to the next line whole, the same
 * atomic-token treatment a bare URL already gets for free from having no
 * spaces at all. `appendLineWithLinks` below matches these tokens back out
 * of each wrapped line by their exact (escaped) text.
 */
function extractMarkdownLinks(text: string): {
  measureText: string;
  links: LinkRange[];
} {
  const links: LinkRange[] = [];
  const pattern = cachedMarkdownLinkPattern;
  pattern.lastIndex = 0;
  let lastIndex = 0;
  let measureText = "";
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    measureText += text.slice(lastIndex, match.index);
    const [, label, href] = match;
    const token = label.replace(/\s+/g, "\u00a0");
    links.push({
      start: measureText.length,
      end: measureText.length + token.length,
      href,
      glued: true
    });
    measureText += token;
    lastIndex = match.index + match[0].length;
  }
  measureText += text.slice(lastIndex);

  return { measureText, links };
}

/** Every clickable range of `measureText`: its markdown links (already
 * found by `extractMarkdownLinks`) plus any bare URL outside them. */
function collectLinkRanges(
  measureText: string,
  mdLinks: LinkRange[]
): LinkRange[] {
  const ranges = [...mdLinks];
  const pattern = cachedUrlPattern;
  // Scan only the gaps between markdown links, so a label (which can itself
  // be a URL) can't swallow a bare URL that follows it, or vice versa.
  const sorted = [...mdLinks].sort((m, n) => m.start - n.start);
  let from = 0;
  const scan = (gapStart: number, gapEnd: number) => {
    if (gapEnd <= gapStart) return;
    const gap = measureText.slice(gapStart, gapEnd);
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(gap)) !== null) {
      const start = gapStart + match.index;
      ranges.push({
        start,
        end: start + match[0].length,
        href: match[0],
        glued: false
      });
    }
  };
  for (const link of sorted) {
    scan(from, link.start);
    from = link.end;
  }
  scan(from, measureText.length);
  return ranges.sort((m, n) => m.start - n.start);
}

const LINK_GROUP_ATTR = "data-link-group";
const LINK_HOVER_CLASS = "ogma-annotation-link-hover";

/** A link wrapped over several lines is several `<a>` elements, and CSS
 * `:hover` only reaches the one under the pointer. Mirror the hover onto
 * every piece sharing its group id so the whole link underlines together. */
function enableLinkGroupHover(textEl: SVGTextElement): void {
  const setHover = (evt: Event, on: boolean) => {
    const anchor = (evt.target as Element | null)?.closest?.(
      `a[${LINK_GROUP_ATTR}]`
    );
    if (!anchor) return;
    const group = anchor.getAttribute(LINK_GROUP_ATTR);
    textEl
      .querySelectorAll(`a[${LINK_GROUP_ATTR}="${group}"]`)
      .forEach((a) => a.classList.toggle(LINK_HOVER_CLASS, on));
  };
  textEl.addEventListener("mouseover", (evt) => setHover(evt, true));
  textEl.addEventListener("mouseout", (evt) => setHover(evt, false));
}

/** Appends `text[lineStart, lineEnd)` - one wrapped line - to `tspan`: plain
 * text nodes interleaved with real SVG `<a>` elements for the parts of
 * each range of `ranges` that fall on this line (each carrying the range's
 * full href). `suffix` (the truncation "…") is appended as plain text. */
function appendLineWithLinks(
  tspan: SVGTSpanElement,
  text: string,
  lineStart: number,
  lineEnd: number,
  ranges: LinkRange[],
  suffix = ""
): void {
  let pos = lineStart;
  // `ranges` is sorted and non-overlapping, so binary-search the first one
  // reaching this line and stop at the first one past it, instead of
  // visiting every range for every line.
  let lo = 0;
  let hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid].end <= lineStart) lo = mid + 1;
    else hi = mid;
  }
  for (let index = lo; index < ranges.length; index++) {
    const range = ranges[index];
    if (range.start >= lineEnd) break;
    const from = Math.max(range.start, lineStart);
    const to = Math.min(range.end, lineEnd);
    if (from > pos) {
      tspan.appendChild(document.createTextNode(text.slice(pos, from)));
    }
    const piece = text.slice(from, to);
    const a = document.createElementNS("http://www.w3.org/2000/svg", "a");
    a.setAttribute("href", range.href);
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noopener noreferrer");
    a.setAttribute("class", ANNOTATION_LINK_CLASS);
    // Pieces of one link on different lines share an id, so hovering one
    // can highlight them all (see enableLinkGroupHover).
    a.setAttribute(LINK_GROUP_ATTR, `${index}`);
    a.textContent = range.glued ? piece.replace(/\u00a0/g, " ") : piece;
    tspan.appendChild(a);
    pos = to;
  }
  if (pos < lineEnd) {
    tspan.appendChild(document.createTextNode(text.slice(pos, lineEnd)));
  }
  if (suffix) tspan.appendChild(document.createTextNode(suffix));
}

/** Where each wrapped line sits in the laid-out text: `[start, end)` offsets
 * (lines are consecutive substrings; whitespace/newlines at wrap points
 * are skipped over). */
function lineOffsets(
  text: string,
  lines: Array<{ text: string }>
): Array<[number, number]> {
  const offsets: Array<[number, number]> = [];
  let from = 0;
  for (const line of lines) {
    const at = text.indexOf(line.text, from);
    const start = at === -1 ? from : at;
    offsets.push([start, start + line.text.length]);
    from = start + line.text.length;
  }
  return offsets;
}

/** Cuts `text` (already run through `extractMarkdownLinks`) to whatever
 * fits `maxWidth` on a single visual line: `[start, end)` is the part to
 * show and `ellipsis` says to append "…" because the text didn't fit whole.
 * Reuses the same `@chenglou/pretext` layout already trusted for content
 * wrapping/overflow below, with a tall lineHeight cap so it never wraps to
 * a second row. Returns offsets rather than a string so links keep their
 * full target even when the label or URL is cut. */
function truncateToOneLine(
  text: string,
  fontString: string,
  maxWidth: number
): { start: number; end: number; ellipsis: boolean } {
  const prepared = prepareWithSegments(text, fontString, {
    whiteSpace: "pre-wrap",
    wordBreak: "normal"
  });
  const { lines } = layoutWithLines(prepared, maxWidth, 1e6);
  if (lines.length === 0) return { start: 0, end: 0, ellipsis: false };
  const [[start, end]] = lineOffsets(text, [lines[0]]);
  if (lines.length === 1) return { start, end, ellipsis: false };
  return {
    start,
    end: start + lines[0].text.trimEnd().length,
    ellipsis: true
  };
}

/** True when `annotation`'s content, wrapped for a `width`x`height` box at
 * `fontScale`, has more lines than fit (i.e. drawContent would add "…").
 * Mirrors drawContent's wrap/line-count math (incl. the author line). */
export function isTextTruncated(
  annotation: Text,
  width: number,
  height: number,
  fontScale: number | undefined,
  state?: AnnotationState
): boolean {
  const content = annotation.properties.content || "";
  if (!content) return false;
  const {
    fontSize = defaultTextStyle.fontSize,
    font = defaultTextStyle.font,
    padding = 0,
    fontWeight
  } = annotation.properties.style || {};
  const size = getEffectiveFontSize(fontSize, fontScale);
  const lineHeight = size * TEXT_LINE_HEIGHT;
  const fontString =
    `${fontWeight === "bold" ? "bold " : ""}${size}px ${font}`.replace(
      /(px)+/g,
      "px"
    );
  const { measureText } = extractMarkdownLinks(content);
  const prepared = prepareWithSegments(measureText, fontString, {
    whiteSpace: "pre-wrap",
    wordBreak: "normal"
  });
  const { lines } = layoutWithLines(prepared, width - padding * 2, lineHeight);
  const authorSpan = getAuthorReservedHeight(annotation, state);
  const maxHeight =
    height - padding - contentBottomReserve(padding, authorSpan);
  const maxLineCount = Math.max(1, Math.floor(maxHeight / lineHeight));
  return lines.length > maxLineCount;
}

/**
 * @function draw
 * @param annotation the annotation to draw
 * @param g the group in which the text should be drawn
 */
function drawContent(
  annotation: Text,
  parent: SVGGElement,
  x: number = 0,
  y: number = 0,
  state?: AnnotationState,
  isExporting = false
) {
  // make sure text does not overflow
  const { width, height } = getTextSize(annotation);
  const {
    fontSize = defaultTextStyle.fontSize,
    font = defaultTextStyle.font,
    padding = 0,
    fontScale,
    fontWeight,
    fixedSize = defaultTextStyle.fixedSize
  } = annotation.properties.style || {};

  if (width === height && width === 0) return;

  const effectiveFontSize = getEffectiveFontSize(fontSize, fontScale);

  // Use 1.2 line-height for better readability (20% more than font size)
  const lineHeight = effectiveFontSize * TEXT_LINE_HEIGHT;
  // "bold " prefix folded into the CSS font shorthand so both pretext's
  // measurement/wrap (which reads this exact string) and firstLineDy()'s
  // metrics cache (keyed on it below) account for bold's wider glyphs -
  // a plain `font-weight` SVG attribute wouldn't reach either of those.
  const fontString =
    `${fontWeight === "bold" ? "bold " : ""}${effectiveFontSize}px ${font}`.replace(
      /(px)+/g,
      "px"
    );
  const maxWidth = width - padding * 2;

  // Scalable (non-fixedSize) text's on-screen size is effectiveFontSize *
  // zoom - the containing <g>'s local transform uses scale=1 for it (see
  // getScreenAlignedTransform in store/index.ts), fully inheriting Ogma's
  // own graph-to-screen zoom scaling. fixedSize text's on-screen size is
  // always effectiveFontSize (that local transform cancels zoom via
  // invZoom instead), so it's never subject to this. Never applies during
  // export either, matching the viewport-culling precedent in
  // renderer/shapes/index.ts - an export should never silently drop text
  // just because it was sub-pixel at the current preview zoom.
  const zoomScale = fixedSize ? 1 : (state?.zoom ?? 1);
  const minReadableFontSize = state?.options?.minReadableFontSize ?? 0;
  const canSkipForSize = !isExporting && minReadableFontSize > 0;
  const contentTooSmall =
    canSkipForSize && effectiveFontSize * zoomScale < minReadableFontSize;

  // Author line (if shown) reserves fixed space at the bottom of the box -
  // computed before maxHeight so content wrapping already accounts for it.
  // Fixed one-line height regardless of content length; box never grows to
  // fit it (ellipsis-truncated instead, see below).
  const authorText = annotation.properties.author?.trim();
  const showAuthorLine =
    annotation.properties.style?.showAuthor === true && !!authorText;
  const resolvedAuthorStyle = showAuthorLine
    ? resolveAuthorStyle(
        annotation.properties.style?.authorStyle,
        state?.options?.authorStyle
      )
    : null;
  const authorFontSize = resolvedAuthorStyle
    ? getEffectiveFontSize(resolvedAuthorStyle.fontSize, undefined)
    : 0;
  // Independent of the content-size check above: the author line's own
  // (usually smaller) font can cross the threshold before or after the
  // main content's does.
  const authorTooSmall =
    canSkipForSize && authorFontSize * zoomScale < minReadableFontSize;
  const renderAuthorLine = showAuthorLine && !authorTooSmall;
  const authorLineHeight = renderAuthorLine
    ? authorFontSize * TEXT_LINE_HEIGHT
    : 0;

  // Tiny box + author line can push this to <= 0; maxLineCount's own
  // Math.max(1, ...) floor below still guarantees content gets at least
  // one line, at the cost of overlapping the author line in that edge case.
  const maxHeight =
    height -
    padding -
    contentBottomReserve(
      padding,
      renderAuthorLine ? padding + authorLineHeight : 0
    );

  const content = annotation.properties.content || "";

  if (content.length > 0 && !contentTooSmall) {
    // Markdown links are substituted with their (glued) label before this
    // ever reaches pretext - see extractMarkdownLinks - so word-wrap can't
    // split a multi-word label across two lines.
    const { measureText, links } = extractMarkdownLinks(content);
    // Computed once for the whole content block, on the unwrapped text.
    const linkRanges = collectLinkRanges(measureText, links);
    const prepared = prepareWithSegments(measureText, fontString, {
      whiteSpace: "pre-wrap",
      wordBreak: "normal"
    });
    const { lines } = layoutWithLines(prepared, maxWidth, lineHeight);

    const maxLineCount = Math.max(1, Math.floor(maxHeight / lineHeight));
    const visibleLines = lines.slice(0, maxLineCount);

    const offsets = lineOffsets(measureText, visibleLines);
    const truncated = lines.length > maxLineCount && visibleLines.length > 0;

    const textEl = createSVGElement<SVGTextElement>("text");
    textEl.setAttribute("font-size", `${effectiveFontSize}`);
    textEl.setAttribute("font-family", `${font}`);
    if (fontWeight === "bold") textEl.setAttribute("font-weight", "bold");
    textEl.setAttribute(
      "transform",
      `translate(${x + padding}, ${y + padding})`
    );

    // Each line gets an absolute `y` (line index * lineHeight), not a `dy`
    // chained off the previous tspan - a blank line's tspan has zero
    // characters, and browsers don't advance the text-layout cursor by a
    // tspan's dy when it has no glyphs to attach it to. With relative dy
    // chaining, that silently swallows the blank line's vertical space:
    // consecutive blank lines (or any blank line at all) end up rendering
    // as if they were never there. An absolute y per line has no such
    // dependency on what the previous tspan did or didn't contain.
    const firstDy = firstLineDy(fontString, lineHeight);
    visibleLines.forEach((line, i) => {
      const tspan = createSVGElement<SVGTSpanElement>("tspan");
      tspan.setAttribute("x", "0");
      tspan.setAttribute("y", `${firstDy + i * lineHeight}`);
      let [start, end] = offsets[i];
      let suffix = "";
      if (truncated && i === visibleLines.length - 1) {
        end = start + line.text.trimEnd().length;
        suffix = "…";
      }
      appendLineWithLinks(tspan, measureText, start, end, linkRanges, suffix);
      textEl.appendChild(tspan);
    });

    enableLinkGroupHover(textEl);
    parent.appendChild(textEl);
  }

  if (renderAuthorLine && resolvedAuthorStyle) {
    const authorFontString =
      `${resolvedAuthorStyle.fontWeight === "bold" ? "bold " : ""}${authorFontSize}px ${resolvedAuthorStyle.font}`.replace(
        /(px)+/g,
        "px"
      );
    const maxAuthorWidth = width - padding * 2;
    const { measureText: authorMeasureText, links: authorLinks } =
      extractMarkdownLinks(authorText!);
    const authorLinkRanges = collectLinkRanges(authorMeasureText, authorLinks);
    const authorCut = truncateToOneLine(
      authorMeasureText,
      authorFontString,
      maxAuthorWidth
    );

    const authorEl = createSVGElement<SVGTextElement>("text");
    authorEl.setAttribute("font-size", `${authorFontSize}`);
    authorEl.setAttribute("font-family", resolvedAuthorStyle.font);
    authorEl.setAttribute("fill", resolvedAuthorStyle.color);
    if (resolvedAuthorStyle.fontWeight === "bold")
      authorEl.setAttribute("font-weight", "bold");
    authorEl.classList.add("annotation-text-author");

    const authorTop = y + height - padding - authorLineHeight;
    authorEl.setAttribute(
      "transform",
      `translate(${x + padding}, ${authorTop})`
    );

    const tspan = createSVGElement<SVGTSpanElement>("tspan");
    tspan.setAttribute("x", "0");
    tspan.setAttribute(
      "dy",
      `${firstLineDy(authorFontString, authorLineHeight)}`
    );
    appendLineWithLinks(
      tspan,
      authorMeasureText,
      authorCut.start,
      authorCut.end,
      authorLinkRanges,
      authorCut.ellipsis ? "…" : ""
    );
    authorEl.appendChild(tspan);

    enableLinkGroupHover(authorEl);
    parent.appendChild(authorEl);
  }
}
