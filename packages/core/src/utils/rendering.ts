/**
 * CSS class applied to every clickable URL anchor rendered inside text and
 * comment content. Single source of truth shared by the renderers (which add
 * it) and the interaction handlers (which detect it to let link clicks open
 * the URL instead of selecting/editing the annotation).
 */
export const ANNOTATION_LINK_CLASS = "ogma-annotation-link";

/**
 * Returns true if the given event target is, or is inside, an annotation link
 * anchor. Used by click/mousedown handlers to skip selection/edit when the
 * user clicked a URL.
 */
export function isAnnotationLinkTarget(target: EventTarget | null): boolean {
  let el = target as Element | null;
  while (el) {
    if (el.classList && el.classList.contains(ANNOTATION_LINK_CLASS))
      return true;
    el = el.parentElement;
  }
  return false;
}

const UI_ROOT_ATTRIBUTE = "data-ogma-annotations-ui";

/**
 * Marks `root` as the library's own UI (a toolbar, the style panel): a
 * press inside it is a press on that UI, not on the graph under it, even
 * when the root sits inside the graph container.
 */
export function markUIRoot(root: HTMLElement) {
  root.setAttribute(UI_ROOT_ATTRIBUTE, "");
}

/** Whether `evt` happened inside UI marked with markUIRoot. Goes by
 * composedPath(), so it also works inside a shadow root. */
export function isUIEvent(evt: Event): boolean {
  return evt
    .composedPath()
    .some(
      (node) => node instanceof Element && node.hasAttribute(UI_ROOT_ATTRIBUTE)
    );
}

/**
 * Source for the bare-URL matcher used to autolink text/comment content.
 * Excludes whitespace and `<` so it never swallows a following HTML tag
 * when the match is injected into escaped HTML (comment renderer), and
 * `)` so a markdown link's closing paren - see `createMarkdownLinkPattern`
 * - never gets pulled into a bare URL match around it.
 */
const URL_REGEX_SOURCE = "(https?://[^\\s)<]+)";

/**
 * Returns a fresh global RegExp for matching URLs. A new instance per call
 * avoids shared `lastIndex` state between the .exec() loop (text renderer)
 * and .replace() (comment renderer).
 */
export function createUrlPattern(): RegExp {
  return new RegExp(URL_REGEX_SOURCE, "g");
}

/**
 * Source for the markdown-style `[label](url)` link matcher used by the
 * Text renderer (content and author line). Matched and substituted with
 * just its label *before* word-wrap/truncation runs - see
 * `renderer/shapes/text.ts`'s `extractMarkdownLinks` - so a multi-word
 * label can never be split across two wrapped lines by a naive
 * post-wrap regex pass. Groups: 1 = label, 2 = url.
 */
const MARKDOWN_LINK_REGEX_SOURCE =
  "\\[([^\\]\\n]+)\\]\\((https?://[^\\s)<]+)\\)";

/**
 * Returns a fresh global RegExp matching a markdown-style `[label](url)`
 * link. Fresh instance per call for the same reason as `createUrlPattern`.
 */
export function createMarkdownLinkPattern(): RegExp {
  return new RegExp(MARKDOWN_LINK_REGEX_SOURCE, "g");
}

/**
 * Escapes regex metacharacters in `text` so it can be dropped into a
 * dynamically-built RegExp source as a literal match. Used to match a
 * link's exact substituted label back out of a wrapped line of text.
 */
export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
) {
  // Clamp radius to prevent it from being larger than half the width or height
  const maxRadius = Math.min(width / 2, height / 2);
  const r = Math.min(radius, maxRadius);

  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + width - r, y);
  ctx.quadraticCurveTo(x + width, y, x + width, y + r);
  ctx.lineTo(x + width, y + height - r);
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  ctx.lineTo(x + r, y + height);
  ctx.quadraticCurveTo(x, y + height, x, y + height - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}
