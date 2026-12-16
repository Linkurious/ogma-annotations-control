import { Overlay, Ogma } from "@linkurious/ogma";
import { LAYERS, TEXT_LINE_HEIGHT } from "../constants";
import { Store } from "../store";
import {
  Id,
  Text,
  Comment,
  defaultTextStyle,
  CommentStyle,
  isComment,
  defaultCommentStyle
} from "../types";
import { getBoxSize, getEffectiveFontSize } from "../utils/utils";
import { getAuthorReservedHeight } from "../renderer/shapes/text";
import {
  FORMAT_BOLD,
  FORMAT_ITALIC,
  FORMAT_STRIKE,
  FORMAT_UNDERLINE,
  toggleFormat,
  type RichFormat
} from "../utils/richText";

// Send-button dimensions in screen pixels (before effectiveScale), and the
// fallback minimum height for fixed-size auto-grow when the style doesn't
// specify one.
const SEND_BUTTON_SIZE = 24;
const SEND_BUTTON_PADDING = 4;
const SEND_BUTTON_ICON_SIZE = 16;
const DEFAULT_MIN_HEIGHT = 50;

export class TextArea {
  private layer: Overlay;
  private textarea: HTMLTextAreaElement;
  private sendButton: HTMLButtonElement | null = null;
  public isFocused: boolean;
  private unsubscribe: () => void;
  private fixedSize: boolean;

  constructor(
    private ogma: Ogma,
    private store: Store,
    private annotation: Id,
    private onSendHandler: () => void = () => {}
  ) {
    const annotationData = this.getAnnotation()!;
    const state = this.store.getState();
    const showSendButton =
      isComment(annotationData) && (state.options?.showSendButton ?? true);
    const sendButtonIcon = state.options?.sendButtonIcon || "";
    const isMac =
      typeof navigator !== "undefined" &&
      /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
    const sendShortcutLabel = isMac ? "⌘Enter" : "Ctrl+Enter";
    const placeholderText =
      annotationData.properties.style?.placeholder ||
      state.options?.textPlaceholder ||
      "Enter text";

    // Resolve fixedSize before getPosition/getSize since both read this.fixedSize.
    // fixedSize overlays use scaled:false (screen-pixel space) to avoid the browser
    // minimum-font-size trap: with scaled:true the CSS font becomes fontSize/zoom,
    // browsers clamp that to ~10 px, then scale(zoom) blows it up.
    const defaults = isComment(annotationData)
      ? defaultCommentStyle
      : defaultTextStyle;
    this.fixedSize =
      annotationData.properties.style?.fixedSize ?? defaults.fixedSize ?? false;

    const position = this.getPosition();
    const size = this.getSize();

    this.layer = this.ogma.layers.addOverlay(
      {
        element: `<div class="ogma-annotation-text-editor">
          <textarea wrap="on" name="annotation-text--input" spellcheck="false" placeholder="${placeholderText}"></textarea>
          ${
            showSendButton
              ? `<button class="ogma-send-button" type="button" title="Send (${sendShortcutLabel})">
            <span class="ogma-send-button-icon">${sendButtonIcon}</span>
          </button>`
              : ""
          }
        </div>`,
        position,
        size,
        // fixedSize annotations must not be scaled by Ogma's zoom transform.
        // Non-fixedSize annotations live in graph space and scale naturally.
        scaled: !this.fixedSize
      },
      LAYERS.EDITOR
    );
    // The `LAYERS.EDITOR > LAYERS.SHAPES` index passed above doesn't
    // actually control stacking order by itself - the Shapes SVG layer
    // (arrows/comments, including this annotation's own connector) is
    // created once, early, at Control construction, while this overlay is
    // created fresh per edit session, much later; layers otherwise just
    // append in creation order, so without this the long-lived shapes
    // layer paints over this one regardless of its higher LAYERS index,
    // leaving the connector visually on top of the box while editing.
    this.layer.moveToTop();
    this.textarea = this.layer.element.querySelector("textarea")!;
    this.textarea.setAttribute("wrap", "on");
    this.textarea.setAttribute("spellcheck", "false");
    this.textarea.value = annotationData.properties.content || "";

    if (showSendButton) {
      this.sendButton = this.layer.element.querySelector(".ogma-send-button")!;
      this.sendButton.addEventListener("click", this.onSendClick);
      this.updateSendButtonState();
    }

    this.isFocused = false;

    this.textarea.addEventListener("focus", this.onFocus);
    this.textarea.addEventListener("blur", this.onBlur);
    this.textarea.addEventListener("input", this.onInput);
    this.textarea.addEventListener("keyup", this.onKeyup);
    this.textarea.addEventListener("keydown", this.onKeydown);
    this.textarea.addEventListener("wheel", this.onMouseEvent);
    this.textarea.addEventListener("mouseup", this.onMouseEvent);
    this.textarea.addEventListener("mousedown", this.onMouseEvent);
    this.textarea.addEventListener("click", this.onMouseEvent);
    this.textarea.addEventListener("drag", this.onMouseEvent);
    this.updateStyle();
    this.updatePosition();
    this.textarea.focus();

    this.unsubscribe = this.store.subscribe(
      (state) => ({
        rotation: state.rotation,
        zoom: state.zoom,
        annotation: state.features[this.annotation]
      }),
      this.update,
      {
        equalityFn: (a, b) =>
          a.rotation === b.rotation &&
          a.zoom === b.zoom &&
          a.annotation === b.annotation
      }
    );
  }

  private getAnnotation(): Text | Comment | undefined {
    const state = this.store.getState();
    if (!state.liveUpdates[this.annotation]) {
      state.startLiveUpdate([this.annotation]);
    }
    const annotation = state.getFeature(this.annotation!);
    const liveUpdates = state.liveUpdates[this.annotation!];
    if (annotation && liveUpdates) {
      return { ...annotation, ...liveUpdates } as Text;
    }
    return annotation as Text | undefined;
  }

  private getPosition() {
    const annotation = this.getAnnotation() as Text | undefined;
    if (!annotation) return { x: 0, y: 0 };

    const style = annotation.properties.style as CommentStyle | undefined;
    const maxHeight = style?.maxHeight;
    const zoom = this.store.getState().zoom;
    const borderWidth = getBorderWidth(annotation);

    // Get center coordinates (in graph space)
    const [cx, cy] = annotation.geometry.coordinates as [number, number];

    const width = annotation.properties.width;
    let height = annotation.properties.height;

    // Cap height at maxHeight for position calculation (in graph space)
    if (maxHeight) {
      height = Math.min(height, maxHeight);
    }

    // Use this.fixedSize (set in constructor from style + defaults) so comments
    // without an explicit fixedSize in their style still get the correct scale.
    const scale = this.fixedSize ? 1 / zoom : 1;

    // Calculate top-left corner from center
    return {
      x: cx - (width * scale) / 2 + borderWidth * scale,
      y: cy - (height * scale) / 2 + borderWidth * scale
    };
  }

  private getSize() {
    const annotation = this.getAnnotation();
    if (!annotation) return { width: 0, height: 0 };
    const size = getBoxSize(annotation);
    const borderWidth = getBorderWidth(annotation as Text);
    const style = annotation.properties.style as CommentStyle | undefined;
    const maxHeight = style?.maxHeight;

    // With scaled:!fixedSize, Ogma handles all zoom compensation:
    // - fixedSize (scaled:false): annotation dimensions are screen pixels, used as-is.
    // - non-fixedSize (scaled:true): annotation dimensions are graph units, Ogma scales by zoom.
    // In both cases the CSS size equals the annotation dimension directly.
    let height = size.height - borderWidth * 2;

    if (maxHeight) {
      height = Math.min(height, maxHeight - borderWidth * 2);
    }
    // Stop short of the author line's region (same calc drawContent uses to
    // reserve it) so the textarea overlay doesn't cover it - the author
    // line stays visible/live-updating underneath while editing, instead
    // of only showing up after edit mode ends.
    const authorReserved = getAuthorReservedHeight(
      annotation as Text,
      this.store.getState()
    );
    height = Math.max(0, height - authorReserved);
    // Button is rendered within the same height using CSS grid (1fr auto),
    // not added to the total height.
    return {
      width: size.width - borderWidth * 2,
      height
    };
  }

  private updateStyle() {
    const annotation = this.getAnnotation();
    if (!annotation) return;

    // Use appropriate defaults based on annotation type
    const defaults = isComment(annotation)
      ? defaultCommentStyle
      : defaultTextStyle;
    const {
      font,
      fontSize = defaults.fontSize,
      borderRadius,
      color,
      background = defaults.background,
      padding = 0,
      fixedSize = defaults.fixedSize,
      fontScale,
      fontWeight
    } = annotation.properties.style || defaults;
    const textArea = this.textarea;
    const editorEl = this.layer.element as HTMLElement;

    // effectiveScale is 1 for both paths: fixedSize (scaled:false) uses screen pixels
    // directly; non-fixedSize (scaled:true) passes graph units and Ogma applies zoom.
    const effectiveScale = 1;
    const effectiveFontSize = getEffectiveFontSize(fontSize, fontScale);
    const scaledFontSize = effectiveFontSize * effectiveScale;
    const scaledPadding = padding * effectiveScale;

    // Style the parent container
    const editorStyle = editorEl.style;
    editorStyle.display = "grid";
    editorStyle.gridTemplateRows = "1fr auto";
    editorStyle.boxSizing = "border-box";
    editorStyle.background = background || "transparent";
    editorStyle.borderRadius = `${(borderRadius || 0) * effectiveScale}px`;
    editorStyle.padding = `${scaledPadding}px`;
    editorStyle.transformOrigin = "center";
    editorStyle.transform = `rotate(${this.store.getState().rotation}rad)`;

    // Add shadow for comments (matching SVG shadow)
    if (annotation.properties.type === "comment") {
      const commentStyle = annotation.properties.style as
        | CommentStyle
        | undefined;
      const showShadow = commentStyle?.shadow !== false;
      editorStyle.boxShadow = showShadow
        ? "0 2px 8px rgba(0, 0, 0, 0.15)"
        : "none";
    }

    // Style the textarea
    const textAreaStyle = textArea.style;
    textAreaStyle.fontFamily = font || "sans-serif";
    textAreaStyle.fontWeight = fontWeight || "normal";
    textAreaStyle.fontSize = `${scaledFontSize}px`;
    textAreaStyle.lineHeight = `${scaledFontSize * TEXT_LINE_HEIGHT}px`;
    textAreaStyle.padding = "0";
    textAreaStyle.border = "none";
    textAreaStyle.outline = "none";
    textAreaStyle.boxSizing = "border-box";
    textAreaStyle.color = color || "black";
    textAreaStyle.background = "transparent";
    textAreaStyle.flex = "1";
    textAreaStyle.minHeight = "0";
    textAreaStyle.resize = "none";

    // Scale button via width/height to maintain same screen size regardless of zoom
    // (transform: scale() doesn't affect layout, causing a gap in the grid)
    if (this.sendButton) {
      const buttonSize = SEND_BUTTON_SIZE * effectiveScale;
      const buttonPadding = SEND_BUTTON_PADDING * effectiveScale;
      this.sendButton.style.width = `${buttonSize}px`;
      this.sendButton.style.height = `${buttonSize}px`;
      this.sendButton.style.padding = `${buttonPadding}px`;
      this.sendButton.style.transform = "";
      const icon = this.sendButton.querySelector(
        ".ogma-send-button-icon"
      ) as HTMLElement;
      if (icon) {
        const iconSize = SEND_BUTTON_ICON_SIZE * effectiveScale;
        icon.style.width = `${iconSize}px`;
        icon.style.height = `${iconSize}px`;
      }
    }

    // Enable auto-growing for fixed-size text
    if (fixedSize) {
      const maxHeight = (
        annotation.properties.style as CommentStyle | undefined
      )?.maxHeight;
      // Enable scrolling only when content has reached maxHeight
      const needsScroll =
        maxHeight && annotation.properties.height >= maxHeight;
      textAreaStyle.overflowY = needsScroll ? "auto" : "hidden";
      textAreaStyle.overflowX = "hidden";
    } else {
      // Fixed-dimension box: content can't grow the box, so show a scrollbar
      // instead of overflowing past the canvas/box edges.
      textAreaStyle.overflowY = "auto";
      textAreaStyle.overflowX = "hidden";
    }
  }

  private updatePosition() {
    this.layer.setPosition(this.getPosition());
  }

  private onFocus = () => {
    this.isFocused = true;
  };

  private onBlur = () => {
    // apply changes
    if (this.getAnnotation()) this.updateContent();
    this.isFocused = false;
  };
  private onKeyup = (evt: KeyboardEvent) => {
    if (evt.key === "Escape") {
      this.textarea.blur();
    }
    evt.stopPropagation();
  };
  /** Cmd/Ctrl+B / I / U and Cmd/Ctrl+Shift+X toggle inline formatting
   * (**bold**, *italic*, __underline__, ~~strike~~) around the selection. */
  private getShortcutFormat(evt: KeyboardEvent): RichFormat | null {
    if (!(evt.metaKey || evt.ctrlKey) || evt.altKey || evt.isComposing)
      return null;
    // On non-Latin layouts `key` is e.g. "и" for the B key; fall back to the
    // physical key then.
    const key = /^[a-z]$/i.test(evt.key)
      ? evt.key.toLowerCase()
      : evt.code.replace(/^Key/, "").toLowerCase();
    if (key === "b" && !evt.shiftKey) return FORMAT_BOLD;
    if (key === "i" && !evt.shiftKey) return FORMAT_ITALIC;
    if (key === "u" && !evt.shiftKey) return FORMAT_UNDERLINE;
    if (key === "x" && evt.shiftKey) return FORMAT_STRIKE;
    return null;
  }

  private applyFormat(format: RichFormat) {
    const ta = this.textarea;
    const result = toggleFormat(
      ta.value,
      ta.selectionStart,
      ta.selectionEnd,
      format
    );
    const old = ta.value;
    if (result.text !== old) {
      // Replace only the span that changed, so the browser keeps the scroll
      // position and records a small undo step.
      let from = 0;
      while (from < old.length && old[from] === result.text[from]) from++;
      let tail = 0;
      while (
        tail < old.length - from &&
        tail < result.text.length - from &&
        old[old.length - 1 - tail] ===
          result.text[result.text.length - 1 - tail]
      )
        tail++;
      const insert = result.text.slice(from, result.text.length - tail);
      // Prefer execCommand so the edit lands on the native undo stack;
      // fall back to a direct value write where it's unavailable.
      ta.setSelectionRange(from, old.length - tail);
      let done = false;
      try {
        done = document.execCommand("insertText", false, insert);
      } catch {
        done = false;
      }
      if (!done || ta.value !== result.text) {
        ta.value = result.text;
        this.onInput();
      }
    }
    ta.setSelectionRange(result.start, result.end);
  }

  private onKeydown = (evt: KeyboardEvent) => {
    const format = this.getShortcutFormat(evt);
    const annotation = this.getAnnotation();
    // Only text annotations render the markers; comments stay plain.
    if (format && annotation && !isComment(annotation)) {
      evt.preventDefault();
      evt.stopPropagation();
      this.applyFormat(format);
      return;
    }
    // Send on Enter (unless Shift is held for a newline)
    if (evt.key === "Enter" && !evt.isComposing) {
      if (evt.shiftKey) {
        return; // Allow Shift+Enter to insert a newline without sending
      }
      evt.preventDefault();
      // Commit changes and close editor
      this.send();
    }
    evt.stopPropagation();
  };

  private onMouseEvent = (evt: WheelEvent | MouseEvent) => {
    // Stop mouse events from propagating to Ogma (prevents zoom while scrolling for instance)
    evt.stopPropagation();
  };

  private updateContent() {
    const annotation = this.getAnnotation();
    if (!annotation) return;
    // Calculate new height if this is a fixed-size text box (auto-grow)
    let newHeight = annotation.properties.height;
    let newCoordinates = annotation.geometry.coordinates;
    const isFixedSize = annotation.properties.style?.fixedSize;

    if (isFixedSize) {
      // Note: the textarea shows the raw formatting markers, so the box is
      // sized for the raw text; once committed, the renderer wraps the
      // (shorter) stripped text, which may leave a little spare height.
      // Temporarily collapse height so scrollHeight reflects actual content
      const prevHeight = this.textarea.style.height;
      this.textarea.style.height = "0px";
      const textareaScrollHeight = this.textarea.scrollHeight;
      this.textarea.style.height = prevHeight;
      const padding = annotation.properties.style?.padding || 0;

      // The overlay uses scaled:false so the textarea lives in screen-pixel space.
      // scrollHeight is already in the same units as properties.height — no zoom needed.
      // The send button (for comments) occupies a grid row inside the editor div, so its
      // height must be included so the textarea isn't starved of vertical space.
      const sendButtonHeight = this.sendButton
        ? parseFloat(this.sendButton.style.height || "0")
        : 0;
      const requiredHeight =
        textareaScrollHeight + padding * 2 + sendButtonHeight;

      // Get minimum height from style (default if not specified)
      const minHeight =
        (annotation.properties.style as { minHeight?: number })?.minHeight ||
        DEFAULT_MIN_HEIGHT;
      newHeight = Math.max(minHeight, requiredHeight);

      // For comments, don't adjust center position on autogrow - grow around center
      // For text annotations, adjust center to keep top edge fixed
      const maxHeight = (
        annotation.properties.style as CommentStyle | undefined
      )?.maxHeight;
      const oldHeight = annotation.properties.height;
      const heightDelta = newHeight - oldHeight;

      // Only adjust position for non-comment text annotations
      const isCommentAnnotation = isComment(annotation);

      if (!isCommentAnnotation && Math.abs(heightDelta) > 1) {
        const [cx, cy] = annotation.geometry.coordinates as [number, number];

        if (maxHeight && newHeight > maxHeight) {
          // Clamp to maxHeight, only adjust center for the portion up to maxHeight
          const effectiveDelta = maxHeight - oldHeight;
          newHeight = maxHeight;
          if (Math.abs(effectiveDelta) > 1) {
            newCoordinates = [cx, cy + effectiveDelta / 2];
          }
        } else {
          // Normal growth or shrink (below maxHeight)
          newCoordinates = [cx, cy + heightDelta / 2];
        }
      } else if (maxHeight && newHeight > maxHeight) {
        // For comments, just clamp height without moving center
        newHeight = maxHeight;
      }
    }

    // Update content, height, and position (if changed)
    const update = {
      ...annotation,
      properties: {
        ...annotation.properties,
        content: this.textarea.value,
        height: newHeight
      },
      geometry: {
        ...annotation.geometry,
        coordinates: newCoordinates
      }
    } as Text | Comment;

    // If height changed, update the layer size and position
    if (isFixedSize && Math.abs(annotation.properties.height - newHeight) > 1) {
      this.layer.setSize(this.getSize());
      this.layer.setPosition(this.getPosition());
    }

    this.store.getState().applyLiveUpdate(this.annotation, update);
  }

  private onInput = () => {
    this.updateContent();
    this.updateStyle();
    this.updatePosition();
    this.layer.setSize(this.getSize());
    this.updateSendButtonState();
  };

  private onSendClick = (evt: MouseEvent) => {
    evt.preventDefault();
    evt.stopPropagation();
    if (!this.sendButton || this.sendButton.disabled) return;
    this.send();
  };

  // Shared by the send button's click and the Cmd/Ctrl+Enter shortcut.
  private send() {
    // Commit changes and close editor
    this.textarea.blur();
    this.onSendHandler();
  }

  private updateSendButtonState() {
    if (!this.sendButton) return;

    const isEmpty = this.textarea.value.trim().length === 0;
    this.sendButton.disabled = isEmpty;
  }

  public update = () => {
    if (!this.getAnnotation()) return;
    this.updateStyle();
    this.updatePosition();
    this.layer.setSize(this.getSize());
  };

  destroy() {
    this.store.getState().commitLiveUpdates(new Set([this.annotation]));
    this.unsubscribe();
    if (this.sendButton) {
      this.sendButton.removeEventListener("click", this.onSendClick);
    }
    this.layer.destroy();
  }
}

function getBorderWidth(annotation: Text) {
  return annotation.properties.style?.strokeWidth || 0;
}
