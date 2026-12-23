import type { Ogma, Overlay, Point } from "@linkurious/ogma";
import { LAYERS } from "../constants";
import { Store } from "../store";
import { Id, Text, defaultTextStyle, isText } from "../types";
import {
  ANNOTATION_LINK_CLASS,
  TEXT_MORE_CLASS,
  createMarkdownLinkPattern,
  createUrlPattern
} from "../utils/rendering";
import {
  getBoxCenter,
  getEffectiveFontSize,
  getTextSize
} from "../utils/utils";
import { getPlainText, resolveAuthorStyle } from "./shapes/text";

// On-screen font sizes the card keeps to (px), whatever the zoom: it's for
// reading, unlike a note that is only cut short at this zoom.
const MIN_FONT_SIZE = 12;
const MAX_FONT_SIZE = 24;

// Markdown links first (groups 1-2: label, url), then bare URLs (group 3).
const LINKS_SOURCE = `${createMarkdownLinkPattern().source}|${createUrlPattern().source}`;

/**
 * The full text of a text annotation whose box cuts it short, in a card
 * below the box: opened by clicking the eye icon that ends the shortened text
 * (see TEXT_MORE_CLASS), closed by clicking it again, clicking elsewhere,
 * Escape, or a change to the annotation.
 */
export class TextPreview {
  private anchor: HTMLDivElement;
  private overlay: Overlay | null = null;
  private openId: Id | null = null;
  // The click that opened the card, which the document listener also sees.
  private openingClick: Event | null = null;
  private unsubscribe: () => void;

  constructor(
    private ogma: Ogma,
    private store: Store
  ) {
    this.anchor = document.createElement("div");
    this.anchor.className = "ogma-annotation-text-preview-anchor";
    this.ogma.getContainer()?.addEventListener("click", this.onClick);
    this.unsubscribe = this.store.subscribe(
      (state) => state.features,
      this.onFeaturesChanged
    );
  }

  private onClick = (evt: MouseEvent) => {
    const target = evt.target as Element | null;
    const marker = target?.closest?.(`.${TEXT_MORE_CLASS}`);
    const id = marker
      ?.closest("[data-annotation]")
      ?.getAttribute("data-annotation");
    if (!id) return;
    evt.preventDefault();
    if (this.openId !== null && String(this.openId) === id) this.close();
    else {
      this.openingClick = evt;
      this.open(id);
    }
  };

  open(id: Id) {
    const annotation = this.store.getState().getFeature(id);
    if (!annotation || !isText(annotation)) return;
    this.close();
    this.openId = annotation.id;

    const card = document.createElement("div");
    card.className = "ogma-annotation-text-preview";
    card.setAttribute("role", "dialog");
    card.setAttribute("aria-label", getPlainText(annotation));
    // Keep presses in the card (selecting its text, clicking its links) off
    // the graph's own handlers, which would select what's under it.
    ["click", "mousedown", "mousemove", "wheel"].forEach((type) =>
      card.addEventListener(type, (e) => e.stopPropagation())
    );

    // The note's own look, at a readable size.
    const style = annotation.properties.style || {};
    const {
      font = defaultTextStyle.font,
      fontSize = defaultTextStyle.fontSize,
      color = defaultTextStyle.color,
      background = defaultTextStyle.background
    } = style;
    const zoom =
      (style.fixedSize ?? defaultTextStyle.fixedSize)
        ? 1
        : this.ogma.view.getZoom();
    const screenSize = (size: number) =>
      `${Math.min(Math.max(size * zoom, MIN_FONT_SIZE), MAX_FONT_SIZE)}px`;
    card.style.fontFamily = font!;
    card.style.fontSize = screenSize(
      getEffectiveFontSize(fontSize, style.fontScale)
    );
    card.style.fontWeight = style.fontWeight === "bold" ? "bold" : "normal";
    card.style.color = color!;
    // A see-through note would leave the card's text over the graph.
    if (background && background !== "none" && background !== "transparent")
      card.style.background = background;

    const content = document.createElement("div");
    content.className = "ogma-annotation-text-preview-content";
    appendWithLinks(content, annotation.properties.content || "");
    card.appendChild(content);

    const author = annotation.properties.author?.trim();
    if (style.showAuthor === true && author) {
      const authorStyle = resolveAuthorStyle(
        style.authorStyle,
        this.store.getState().options.authorStyle
      );
      const line = document.createElement("div");
      line.className = "ogma-annotation-text-preview-author";
      line.style.fontFamily = authorStyle.font;
      line.style.fontSize = screenSize(
        getEffectiveFontSize(authorStyle.fontSize, undefined)
      );
      line.style.fontWeight = authorStyle.fontWeight;
      line.style.color = authorStyle.color;
      appendWithLinks(line, author);
      card.appendChild(line);
    }

    const { width } = this.screenBox(annotation);
    card.style.minWidth = `${Math.min(Math.max(width, 160), 320)}px`;

    this.anchor.replaceChildren(card);
    this.overlay = this.ogma.layers.addOverlay(
      {
        element: this.anchor,
        position: this.anchorPoint(annotation),
        scaled: false
      },
      LAYERS.TOOLBAR
    );
    this.ogma.events.on("viewChanged", this.onViewChanged);
    document.addEventListener("click", this.onDocumentClick);
    document.addEventListener("keydown", this.onKeyDown);
  }

  close() {
    if (this.openId === null) return;
    this.openId = null;
    this.openingClick = null;
    this.overlay?.destroy();
    this.overlay = null;
    this.anchor.replaceChildren();
    this.ogma.events.off(this.onViewChanged);
    document.removeEventListener("click", this.onDocumentClick);
    document.removeEventListener("keydown", this.onKeyDown);
  }

  isOpen(): boolean {
    return this.openId !== null;
  }

  destroy() {
    this.close();
    this.ogma.getContainer()?.removeEventListener("click", this.onClick);
    this.unsubscribe();
  }

  // The box's size on screen: fixedSize text keeps its size in pixels.
  private screenBox(annotation: Text) {
    const { width, height } = getTextSize(annotation);
    const fixedSize =
      annotation.properties.style?.fixedSize ?? defaultTextStyle.fixedSize;
    const scale = fixedSize ? 1 : this.ogma.view.getZoom();
    return { width: width * scale, height: height * scale };
  }

  // Below the middle of the box's bottom edge as seen on screen: text
  // annotations stay upright when the view rotates.
  private anchorPoint(annotation: Text): Point {
    const center = this.ogma.view.graphToScreenCoordinates(
      getBoxCenter(annotation)
    );
    const { height } = this.screenBox(annotation);
    return this.ogma.view.screenToGraphCoordinates({
      x: center.x,
      y: center.y + height / 2
    });
  }

  private onViewChanged = () => {
    const annotation =
      this.openId !== null
        ? this.store.getState().getFeature(this.openId)
        : undefined;
    if (annotation && isText(annotation))
      this.overlay?.setPosition(this.anchorPoint(annotation));
  };

  private onFeaturesChanged = (
    features: Record<string, unknown>,
    previous: Record<string, unknown>
  ) => {
    if (this.openId === null) return;
    const id = String(this.openId);
    // Removed, or edited (content, size, position): the card would be stale.
    if (features[id] !== previous[id]) this.close();
  };

  private onDocumentClick = (evt: MouseEvent) => {
    if (evt === this.openingClick) return;
    if (this.anchor.contains(evt.target as Node)) return;
    // The marker's own click toggles the card in onClick.
    if ((evt.target as Element | null)?.closest?.(`.${TEXT_MORE_CLASS}`))
      return;
    this.close();
  };

  private onKeyDown = (evt: KeyboardEvent) => {
    if (evt.key === "Escape") this.close();
  };
}

/** Appends `text` to `parent` as text nodes and links (markdown and bare). */
function appendWithLinks(parent: HTMLElement, text: string) {
  const pattern = new RegExp(LINKS_SOURCE, "g");
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > last)
      parent.appendChild(
        document.createTextNode(text.slice(last, match.index))
      );
    const [, label, mdHref, url] = match;
    const a = document.createElement("a");
    a.href = mdHref ?? url;
    a.textContent = label ?? url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.className = ANNOTATION_LINK_CLASS;
    parent.appendChild(a);
    last = match.index + match[0].length;
  }
  if (last < text.length)
    parent.appendChild(document.createTextNode(text.slice(last)));
}
