import { markUIRoot } from "../../utils/rendering";
import { Control } from "../../Control";
import {
  DEFAULT_COMMENT_OFFSET_X,
  DEFAULT_COMMENT_OFFSET_Y,
  EVT_COMPLETE_DRAWING,
  EVT_CANCEL_DRAWING,
  EVT_HISTORY
} from "../../constants";
import type {
  Arrow,
  Box,
  CommentProps,
  CommentArrowStyle,
  Polygon,
  Text
} from "../../types";
import { svgIcon, type IconName } from "../icons";
import type { PanelPlacement, PanelOrientation } from "../layout";

/** Toolbars default to a bottom-docked horizontal bar, unlike the style
 * panel's right-docked vertical default - the natural "drawing tools"
 * position in both demos. */
const DEFAULT_TOOLBAR_PLACEMENT: PanelPlacement = "bottom";
const DEFAULT_TOOLBAR_ORIENTATION: PanelOrientation = "horizontal";

type DrawingMode =
  | "arrow"
  | "comment"
  | "sticky-note"
  | "box"
  | "text"
  | "polygon"
  | "erase"
  | null;

/** One of the toolbar's drawing tools - see `enabledTypes`. */
export type ToolbarDrawingType =
  | "arrow"
  | "comment"
  | "sticky-note"
  | "box"
  | "text"
  | "polygon";

const ALL_DRAWING_TYPES: ToolbarDrawingType[] = [
  "arrow",
  "comment",
  "sticky-note",
  "box",
  "text",
  "polygon"
];

/**
 * Which deletion control(s) the toolbar shows - `"erase"` (default) deletes
 * on click via the erase tool; `"select"` selects an annotation then deletes
 * it with the trash button; `"both"` shows both, since they serve slightly
 * different workflows.
 */
export type DeleteMode = "select" | "erase" | "both";

/**
 * Per-type default style overrides, merged over the toolbar's own built-in
 * defaults (which stay in effect for anything you don't override). See
 * `Control.enableArrowDrawing` etc. for what each shape configures.
 */
export interface AnnotationToolbarStyles {
  arrow?: Partial<Arrow["properties"]["style"]>;
  box?: Partial<Box["properties"]["style"]>;
  text?: Partial<Text["properties"]["style"]>;
  polygon?: Partial<Polygon["properties"]["style"]>;
  comment?: {
    offsetX?: number;
    offsetY?: number;
    commentStyle?: Partial<CommentProps>;
    arrowStyle?: CommentArrowStyle;
  };
  stickyNote?: Partial<Text["properties"]["style"]>;
}

export interface AnnotationToolbarOptions {
  control: Control;
  /**
   * Element the toolbar mounts into. The toolbar creates and manages its
   * own root `<div class="annotation-toolbar">` inside it. Defaults to
   * `document.body`.
   * If the Ogma graph itself is embedded in a smaller/offset container
   * elsewhere on the page (not fullscreen), pass that same container here —
   * otherwise the toolbar docks to the corner of the page instead of the
   * graph. That container also needs CSS `position: relative` (or other
   * non-`static` position) for the toolbar's `position: absolute` docking
   * to be relative to it rather than the next positioned ancestor.
   */
  container?: HTMLElement;
  /**
   * Which screen edge/corner the toolbar docks to. Defaults to `"bottom"`.
   * Change at runtime with {@link AnnotationToolbar.setPlacement}.
   */
  placement?: PanelPlacement;
  /**
   * Whether buttons run left-to-right or stack top-to-bottom. Defaults to
   * `"horizontal"`. Change at runtime with
   * {@link AnnotationToolbar.setOrientation}.
   */
  orientation?: PanelOrientation;
  /**
   * Which drawing tools to show, and in what order. Defaults to all six:
   * `["arrow", "comment", "sticky-note", "box", "text", "polygon"]`.
   */
  enabledTypes?: ToolbarDrawingType[];
  /** Per-type default style overrides for the drawing tool buttons. */
  styles?: AnnotationToolbarStyles;
  /**
   * Which deletion control(s) to show - the erase tool, the
   * select-then-trash button, or both. Defaults to `"erase"`.
   */
  deleteMode?: DeleteMode;
  /** Called when the SVG export button is clicked. Omit to hide the button. */
  onSvgExport?: () => void;
  /** Called when the JSON export button is clicked. Omit to hide the button. */
  onJsonExport?: () => void;
}

/**
 * Styled drawing/undo-redo toolbar: add arrow, comment, box, text and
 * polygon annotations, undo/redo, and delete the current selection. The
 * React equivalent is `AddMenu` (`@linkurious/ogma-annotations-react/ui`) -
 * this class mirrors its buttons and defaults for a vanilla consumer.
 */
export class AnnotationToolbar {
  private control: Control;
  private root: HTMLElement;
  private activeButton: HTMLButtonElement | null = null;
  private undoButton!: HTMLButtonElement;
  private redoButton!: HTMLButtonElement;
  private handleDrawingEnd = () => this.setActiveMode(null);
  private handleHistory = () => this.updateUndoRedo();

  constructor(options: AnnotationToolbarOptions) {
    this.control = options.control;

    const container = options.container ?? document.body;
    // getOgma() is only on the real Control - guard it so a minimal fake
    // control (unit tests construct these) doesn't blow up the constructor.
    const ogmaContainer = this.control.getOgma?.()?.getContainer?.();
    if (
      !options.container &&
      ogmaContainer &&
      ogmaContainer !== document.body
    ) {
      // eslint-disable-next-line no-console
      console.error(
        "[ogma-annotations-control] AnnotationToolbar: no `container` " +
          "option given, defaulting to document.body. If this toolbar " +
          "should dock to the Ogma graph area (e.g. it is embedded in a " +
          "smaller/offset div), pass " +
          "`container: control.getOgma().getContainer()` and give that " +
          "container `position: relative`."
      );
    }
    this.root = document.createElement("div");
    this.root.className = "annotation-toolbar oa-toolbar oa-toolbar-bar";
    this.root.setAttribute("role", "group");
    this.root.setAttribute("aria-label", "Annotation tools");
    this.root.dataset.placement =
      options.placement ?? DEFAULT_TOOLBAR_PLACEMENT;
    this.root.dataset.orientation =
      options.orientation ?? DEFAULT_TOOLBAR_ORIENTATION;
    container.appendChild(this.root);

    ["click", "mousedown", "mousemove"].forEach((evt) =>
      this.root.addEventListener(evt, (e) => e.stopPropagation())
    );
    // Stopped only in the bubble phase: let the graph's capture-phase
    // press handling tell this UI apart too.
    markUIRoot(this.root);

    const enabled = options.enabledTypes ?? ALL_DRAWING_TYPES;
    const styles = options.styles ?? {};

    ALL_DRAWING_TYPES.filter((type) => enabled.includes(type)).forEach((type) =>
      this.root.appendChild(this.drawingButton(type, styles))
    );

    if (enabled.length > 0) this.root.appendChild(this.separator());

    this.undoButton = this.button(null, "undo", "Undo", () =>
      this.control.undo()
    );
    this.redoButton = this.button(null, "redo", "Redo", () =>
      this.control.redo()
    );
    this.root.appendChild(this.undoButton);
    this.root.appendChild(this.redoButton);

    const deleteMode = options.deleteMode ?? "erase";

    if (deleteMode === "erase" || deleteMode === "both") {
      this.root.appendChild(this.separator());
      this.root.appendChild(
        this.button(
          "erase",
          "eraser",
          "Erase (click annotations to delete them)",
          () => {
            if (this.control.isEraseModeActive()) {
              this.control.disableEraseMode();
              this.setActiveMode(null);
            } else {
              this.control.enableEraseMode();
              this.setActiveMode("erase");
            }
          }
        )
      );
    }

    if (deleteMode === "select" || deleteMode === "both") {
      if (deleteMode === "select") this.root.appendChild(this.separator());
      this.root.appendChild(
        this.button(null, "trash", "Delete selected", () => {
          const selected = this.control.getSelectedAnnotations();
          // Filter locked ones out here too, so the rest of a mixed selection still visibly deletes.
          const editable = selected.features.filter((f) =>
            this.control.isAnnotationEditable(f.id)
          );
          if (editable.length > 0)
            this.control.remove({
              type: "FeatureCollection",
              features: editable
            });
        })
      );
    }

    if (options.onJsonExport || options.onSvgExport) {
      this.root.appendChild(this.separator());
      if (options.onJsonExport)
        this.root.appendChild(
          this.button(
            null,
            "download",
            "Export annotations",
            options.onJsonExport
          )
        );
      if (options.onSvgExport)
        this.root.appendChild(
          this.button(null, "camera", "Export SVG", options.onSvgExport)
        );
    }

    this.control.on(EVT_COMPLETE_DRAWING, this.handleDrawingEnd);
    this.control.on(EVT_CANCEL_DRAWING, this.handleDrawingEnd);
    this.control.on(EVT_HISTORY, this.handleHistory);
    this.updateUndoRedo();
  }

  private drawingButton(
    type: ToolbarDrawingType,
    styles: AnnotationToolbarStyles
  ): HTMLButtonElement {
    switch (type) {
      case "arrow":
        return this.button("arrow", "arrow-right", "Add arrow", () => {
          this.control.enableArrowDrawing({
            strokeType: "plain",
            strokeColor: "#3A03CF",
            strokeWidth: 2,
            head: "arrow",
            ...styles.arrow
          });
          this.setActiveMode("arrow");
        });
      case "comment":
        return this.button("comment", "message-square", "Add comment", () => {
          const commentOverride = styles.comment?.commentStyle;
          const arrowOverride = styles.comment?.arrowStyle;
          this.control.enableCommentDrawing({
            offsetX: styles.comment?.offsetX ?? DEFAULT_COMMENT_OFFSET_X,
            offsetY: styles.comment?.offsetY ?? DEFAULT_COMMENT_OFFSET_Y,
            commentStyle: {
              content: "",
              ...commentOverride,
              style: {
                color: "#3A03CF",
                background: "#EDE6FF",
                fontSize: 16,
                font: "IBM Plex Sans",
                ...commentOverride?.style
              }
            },
            arrowStyle: {
              ...arrowOverride,
              style: {
                strokeType: "plain",
                strokeColor: "#3A03CF",
                strokeWidth: 2,
                head: "halo-dot",
                ...arrowOverride?.style
              }
            }
          });
          this.setActiveMode("comment");
        });
      case "sticky-note":
        return this.button(
          "sticky-note",
          "sticky-note",
          "Add sticky note",
          () => {
            this.control.enableStickyNoteDrawing({
              ...styles.stickyNote
            });
            this.setActiveMode("sticky-note");
          }
        );
      case "box":
        return this.button("box", "rectangle-horizontal", "Add box", () => {
          this.control.enableBoxDrawing({
            background: "#EDE6FF",
            borderRadius: 8,
            padding: 12,
            ...styles.box
          });
          this.setActiveMode("box");
        });
      case "text":
        return this.button("text", "type", "Add text", () => {
          this.control.enableTextDrawing({
            font: "IBM Plex Sans",
            fontSize: 24,
            color: "#3A03CF",
            background: "#EDE6FF",
            borderRadius: 8,
            padding: 12,
            ...styles.text
          });
          this.setActiveMode("text");
        });
      case "polygon":
        return this.button(
          "polygon",
          "pentagon",
          "Add polygon (click points, Esc to finish)",
          () => {
            this.control.enablePolygonDrawing({
              strokeColor: "#3A03CF",
              strokeWidth: 2,
              background: "rgba(58, 3, 207, 0.15)",
              ...styles.polygon
            });
            this.setActiveMode("polygon");
          }
        );
    }
  }

  private button(
    mode: DrawingMode,
    icon: IconName,
    tooltip: string,
    onClick: () => void
  ): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "oa-toolbar-button";
    button.dataset.tooltip = tooltip;
    button.setAttribute("aria-label", tooltip);
    // Every mode button here is a toggle (drawing tool or erase); undo/redo/
    // delete/export (mode === null) are plain actions with no pressed state.
    if (mode) button.setAttribute("aria-pressed", "false");
    button.innerHTML = svgIcon(icon, 16);
    button.addEventListener("click", onClick);
    if (mode) button.dataset.mode = mode;
    return button;
  }

  private separator(): HTMLElement {
    const el = document.createElement("span");
    el.className = "oa-toolbar-separator";
    return el;
  }

  private setActiveMode(mode: DrawingMode) {
    if (this.activeButton) {
      this.activeButton.classList.remove("active");
      this.activeButton.setAttribute("aria-pressed", "false");
    }
    this.activeButton = mode
      ? this.root.querySelector<HTMLButtonElement>(`[data-mode="${mode}"]`)
      : null;
    if (this.activeButton) {
      this.activeButton.classList.add("active");
      this.activeButton.setAttribute("aria-pressed", "true");
    }
  }

  private updateUndoRedo() {
    this.undoButton.disabled = !this.control.canUndo();
    this.redoButton.disabled = !this.control.canRedo();
  }

  // Layout
  public setPlacement(placement: PanelPlacement) {
    this.root.dataset.placement = placement;
  }

  public setOrientation(orientation: PanelOrientation) {
    this.root.dataset.orientation = orientation;
  }

  public destroy() {
    this.control.off(EVT_COMPLETE_DRAWING, this.handleDrawingEnd);
    this.control.off(EVT_CANCEL_DRAWING, this.handleDrawingEnd);
    this.control.off(EVT_HISTORY, this.handleHistory);
    this.root.remove();
  }
}
