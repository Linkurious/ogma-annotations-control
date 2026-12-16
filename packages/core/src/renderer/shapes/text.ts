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
  FORMAT_BOLD,
  FORMAT_ITALIC,
  FORMAT_STRIKE,
  FORMAT_UNDERLINE,
  parseRichText,
  type RichLink
} from "../../utils/richText";
import {
  createMarkdownLinkPattern,
  createUrlPattern,
  escapeRegExp,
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

/** One markdown link found by `extractMarkdownLinks`: `token` is what
 * stands in for it in the text handed to pretext's layout (see below),
 * `href` is what it should actually link to. */
interface ExtractedLink {
  token: string;
  href: string;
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
  links: ExtractedLink[];
} {
  const links: ExtractedLink[] = [];
  const pattern = cachedMarkdownLinkPattern;
  pattern.lastIndex = 0;
  let lastIndex = 0;
  let measureText = "";
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    measureText += text.slice(lastIndex, match.index);
    const [, label, href] = match;
    const token = label.replace(/\s+/g, " ");
    links.push({ token, href });
    measureText += token;
    lastIndex = match.index + match[0].length;
  }
  measureText += text.slice(lastIndex);

  return { measureText, links };
}

/** A compiled matcher for one piece of content (the note's body, or its
 * author line): `hrefByToken` is `null` on the common fast path (no
 * markdown links at all), where `pattern` is just the shared cached bare-
 * URL pattern; otherwise `pattern` is a one-off alternation of every
 * markdown link's exact token plus the bare-URL source, and `hrefByToken`
 * maps each token back to its real href. */
interface LinkMatcher {
  pattern: RegExp;
  hrefByToken: Map<string, string> | null;
}

/** Builds the `LinkMatcher` for `mdLinks` once per `drawContent` call (not
 * once per visual line - the previous, wasteful approach) so multi-line
 * content pays for at most one dynamic RegExp compile, and single-line
 * content with no markdown links (by far the common case) pays for none -
 * it just reuses `cachedUrlPattern`. */
function buildLinkMatcher(mdLinks: ExtractedLink[]): LinkMatcher {
  if (mdLinks.length === 0) {
    return { pattern: cachedUrlPattern, hrefByToken: null };
  }
  const hrefByToken = new Map(mdLinks.map((link) => [link.token, link.href]));
  const alternatives = mdLinks.map((link) => escapeRegExp(link.token));
  alternatives.push(cachedUrlPattern.source);
  return { pattern: new RegExp(alternatives.join("|"), "g"), hrefByToken };
}

/** Splits `text` - already the post-`extractMarkdownLinks` measure text, so
 * any markdown link in it is just its (glued) label, not the raw syntax -
 * on links, and appends the pieces to `tspan` as plain text nodes
 * interleaved with real SVG `<a>` elements. Matches `matcher`'s markdown
 * tokens first (rendered as their label, glue character restored to a
 * plain space), then falls back to autolinking any remaining bare URL.
 * Shared by content lines and the author line so link-rendering has one
 * implementation. */
function appendLineWithLinks(
  tspan: SVGTSpanElement,
  text: string,
  matcher: LinkMatcher
): void {
  const { pattern, hrefByToken } = matcher;
  pattern.lastIndex = 0;

  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tspan.appendChild(
        document.createTextNode(text.slice(lastIndex, match.index))
      );
    }
    const mdHref = hrefByToken?.get(match[0]);
    const href = mdHref ?? match[0];
    const label = mdHref !== undefined ? match[0].replace(/ /g, " ") : match[0];
    const a = document.createElementNS("http://www.w3.org/2000/svg", "a");
    a.setAttribute("href", href);
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noopener noreferrer");
    a.setAttribute("class", ANNOTATION_LINK_CLASS);
    a.textContent = label;
    tspan.appendChild(a);
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    tspan.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

/** Font shorthand used to measure/wrap rich text. pretext lays a text out
 * with a single font, so when any run is bold the whole text is measured
 * with the bold face: lines then wrap a little earlier than strictly needed
 * for the regular runs, but a bold run can never overflow the box.
 *
 * Known limitation: italic (and bold-italic) is not measured separately, so
 * in fonts where it is wider than regular a line can overrun the box edge by
 * a few pixels. Per-run measurement would need pretext to accept several
 * fonts per text. */
function richFontString(fontString: string, used: number): string {
  return used & FORMAT_BOLD && !fontString.startsWith("bold ")
    ? `bold ${fontString}`
    : fontString;
}

/** CSS font shorthand for pretext / metrics, with the "bold " prefix folded
 * in (a plain `font-weight` attribute would not reach pretext). */
function buildFontString(
  bold: boolean,
  size: number,
  font: string | undefined
): string {
  return `${bold ? "bold " : ""}${size}px ${font}`.replace(/(px)+/g, "px");
}

/** Parses `content`'s inline formatting and wraps the resulting plain text
 * to `maxWidth`. Shared by drawContent and isTextTruncated so the auto-fit
 * measurement can't drift from what is drawn. */
function layoutRichContent(
  content: string,
  fontString: string,
  maxWidth: number,
  lineHeight: number
) {
  const rich = parseRichText(content);
  const prepared = prepareWithSegments(
    rich.plain,
    richFontString(fontString, rich.used),
    { whiteSpace: "pre-wrap", wordBreak: "normal" }
  );
  const { lines } = layoutWithLines(prepared, maxWidth, lineHeight);
  return { rich, prepared, lines };
}

/** Each wrapped line's `[start, end)` offset in `plain`. The line's start
 * cursor locates it through the segment offsets; when that doesn't land on
 * the line's text (mid-segment breaks, collapsed whitespace) it falls back to
 * searching forward from the previous line's end. */
function getLineRanges(
  plain: string,
  segments: string[],
  lines: Array<{
    text: string;
    start: { segmentIndex: number; graphemeIndex: number };
  }>
): Array<[number, number]> {
  const segmentStart: number[] = [];
  let offset = 0;
  for (const segment of segments) {
    segmentStart.push(offset);
    offset += segment.length;
  }
  const ranges: Array<[number, number]> = [];
  let searchFrom = 0;
  for (const line of lines) {
    const { segmentIndex, graphemeIndex } = line.start;
    let start = segmentStart[segmentIndex] ?? -1;
    if (
      graphemeIndex !== 0 ||
      start < searchFrom ||
      !plain.startsWith(line.text, start)
    ) {
      start = plain.indexOf(line.text, searchFrom);
    }
    if (start === -1) start = searchFrom;
    ranges.push([start, start + line.text.length]);
    searchFrom = start + line.text.length;
  }
  return ranges;
}

/** Applies a run's formatting to the (nested) tspan that renders it. */
function styleRunTspan(tspan: SVGTSpanElement, flags: number): void {
  if (flags & FORMAT_BOLD) tspan.setAttribute("font-weight", "bold");
  if (flags & FORMAT_ITALIC) tspan.setAttribute("font-style", "italic");
  const decorations = [
    flags & FORMAT_UNDERLINE ? "underline" : "",
    flags & FORMAT_STRIKE ? "line-through" : ""
  ].filter(Boolean);
  if (decorations.length)
    tspan.setAttribute("text-decoration", decorations.join(" "));
}

/** Appends one wrapped line (`plain[start, end)`) to `tspan`. The line is
 * cut at every formatting change and every link edge; each piece becomes a
 * text node, wrapped in a styled tspan when it is formatted and in an `<a>`
 * when it is (part of) a link - so a formatted link label keeps its link,
 * and a link split by a style change stays one link target. Markdown link
 * ranges come from the parser; bare URLs are matched on the line's text. */
function appendRichLine(
  tspan: SVGTSpanElement,
  plain: string,
  flags: Uint8Array,
  start: number,
  end: number,
  mdLinks: RichLink[],
  suffix = ""
): void {
  const text = plain.slice(start, end);
  interface LineLink {
    from: number;
    to: number;
    href: string;
    glued: boolean;
  }
  const lineLinks: LineLink[] = [];
  for (const l of mdLinks) {
    const from = Math.max(l.start, start) - start;
    const to = Math.min(l.end, end) - start;
    if (to > from) lineLinks.push({ from, to, href: l.href, glued: true });
  }
  const urlPattern = cachedUrlPattern;
  urlPattern.lastIndex = 0;
  let um: RegExpExecArray | null;
  while ((um = urlPattern.exec(text)) !== null) {
    const from = um.index;
    const to = from + um[0].length;
    if (lineLinks.some((l) => from < l.to && to > l.from)) continue;
    lineLinks.push({ from, to, href: um[0], glued: false });
  }

  const cuts = new Set<number>([0, text.length]);
  for (let i = 1; i < text.length; i++) {
    if (flags[start + i] !== flags[start + i - 1]) cuts.add(i);
  }
  for (const l of lineLinks) {
    cuts.add(l.from);
    cuts.add(l.to);
  }
  const points = [...cuts].sort((m, n) => m - n);

  for (let k = 0; k + 1 < points.length; k++) {
    const from = points[k];
    const to = points[k + 1];
    if (to <= from) continue;
    const link = lineLinks.find((l) => from >= l.from && to <= l.to);
    let piece = text.slice(from, to);
    if (link?.glued) piece = piece.replace(/\u00a0/g, " ");
    let node: Node = document.createTextNode(piece);
    const runFlags = flags[start + from];
    if (runFlags) {
      const span = createSVGElement<SVGTSpanElement>("tspan");
      styleRunTspan(span, runFlags);
      span.appendChild(node);
      node = span;
    }
    if (link) {
      const a = document.createElementNS("http://www.w3.org/2000/svg", "a");
      a.setAttribute("href", link.href);
      a.setAttribute("target", "_blank");
      a.setAttribute("rel", "noopener noreferrer");
      a.setAttribute("class", ANNOTATION_LINK_CLASS);
      a.appendChild(node);
      node = a;
    }
    tspan.appendChild(node);
  }
  if (suffix) tspan.appendChild(document.createTextNode(suffix));
}

/** Truncates `text` (already run through `extractMarkdownLinks`) to
 * whatever fits `maxWidth` on a single visual line, appending "…" when it
 * doesn't fit whole. Reuses the same `@chenglou/pretext` layout already
 * trusted for content wrapping/overflow below, with a tall lineHeight cap
 * so it never wraps to a second row.
 *
 * In the rare case this cuts a still-glued markdown-link token in half,
 * the leftover half no longer matches any `mdLinks` token exactly, so
 * `appendLineWithLinks` just renders it as plain (glued-looking) text
 * instead of a link - a cosmetic edge case, not a crash. */
function truncateToOneLine(
  text: string,
  fontString: string,
  maxWidth: number
): string {
  const prepared = prepareWithSegments(text, fontString, {
    whiteSpace: "pre-wrap",
    wordBreak: "normal"
  });
  const { lines } = layoutWithLines(prepared, maxWidth, 1e6);
  if (lines.length === 0) return "";
  if (lines.length === 1) return lines[0].text;
  return lines[0].text.trimEnd() + "…";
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
  const fontString = buildFontString(fontWeight === "bold", size, font);
  const { lines } = layoutRichContent(
    content,
    fontString,
    width - padding * 2,
    lineHeight
  );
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
  const fontString = buildFontString(
    fontWeight === "bold",
    effectiveFontSize,
    font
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
    // Inline formatting markers (**bold**, *italic*, __underline__,
    // ~~strike~~) are stripped for layout; `flags` keeps the per-character
    // formatting so each wrapped line can be split back into styled runs.
    // Markdown `[label](url)` links are also resolved here: only the
    // label stays in `plain`, with its spaces glued (non-breaking) so
    // word-wrap can't split a multi-word label across two lines, and the
    // link comes back as a range of `plain`.
    const { rich, prepared, lines } = layoutRichContent(
      content,
      fontString,
      maxWidth,
      lineHeight
    );

    const maxLineCount = Math.max(1, Math.floor(maxHeight / lineHeight));
    const visibleLines = lines.slice(0, maxLineCount);

    const lineRanges = getLineRanges(
      rich.plain,
      prepared.segments,
      visibleLines
    );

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
      let [start, end] = lineRanges[i];
      let suffix = "";
      if (truncated && i === visibleLines.length - 1) {
        // Trim, then add "…".
        end = start + line.text.trimEnd().length;
        suffix = "…";
      }
      appendRichLine(
        tspan,
        rich.plain,
        rich.flags,
        start,
        end,
        rich.links,
        suffix
      );
      textEl.appendChild(tspan);
    });

    parent.appendChild(textEl);
  }

  if (renderAuthorLine && resolvedAuthorStyle) {
    const authorFontString = buildFontString(
      resolvedAuthorStyle.fontWeight === "bold",
      authorFontSize,
      resolvedAuthorStyle.font
    );
    const maxAuthorWidth = width - padding * 2;
    const { measureText: authorMeasureText, links: authorLinks } =
      extractMarkdownLinks(authorText!);
    const authorLinkMatcher = buildLinkMatcher(authorLinks);
    const truncatedAuthor = truncateToOneLine(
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
    appendLineWithLinks(tspan, truncatedAuthor, authorLinkMatcher);
    authorEl.appendChild(tspan);

    parent.appendChild(authorEl);
  }
}
