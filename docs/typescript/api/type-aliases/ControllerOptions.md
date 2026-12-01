# Type Alias: ControllerOptions

```ts
type ControllerOptions = object;
```

Options for the annotations control

## Properties

### authorStyle?

```ts
optional authorStyle: Partial<AuthorLineStyle>;
```

Editor-wide default style for every Text annotation's author line. Only
applied when an annotation's `style.showAuthor` is true and
`properties.author` is set; a given field here is overridden by that
annotation's own `style.authorStyle` if set (see `TextStyle.authorStyle`).

---

### canComment()

```ts
canComment: (target) => boolean;
```

Called to decide whether a comment may be attached at the given target
(what is under the click that starts the comment). Defaults to always
`true`. When it returns `false` no comment is created, a `commentDenied`
event is emitted, and comment drawing mode (if started via
`enableCommentDrawing`) stays active so the user can click elsewhere.
While it is active, `commentHover` events report the target under the cursor
so the host can show its own indication.

Keep this cheap and synchronous - it also runs on mouse move while
comment drawing mode is active. Same reactivity note as `isEditable`
applies to changing this after the fact.

#### Parameters

##### target

[`CommentTarget`](CommentTarget.md)

#### Returns

`boolean`

---

### canDetach()

```ts
canDetach: (comment) => boolean;
```

Called to decide whether a comment may be detached from the node, edge
or annotation it points at. Defaults to always `false`. When it returns
`false`, dragging the connector's tip or body away from its target is
refused. When it returns `true`, the connector can be dragged off.

Unless `onTargetRemoved` is set, it also decides what happens when the
target is removed: `false` deletes the comment and its connector, `true`
keeps the comment with a free connector end.

Keep this cheap and synchronous. Same reactivity note as `isEditable`.

#### Parameters

##### comment

[`Comment`](../interfaces/Comment.md)

#### Returns

`boolean`

---

### commentDeniedCursor

```ts
commentDeniedCursor: boolean;
```

Show the `not-allowed` cursor while hovering a target where
`canComment` returns `false` in comment drawing mode. Defaults to `true`.
Set to `false` to indicate it yourself via the `commentHover` event.

---

### commentIcon?

```ts
optional commentIcon: string | (comment) => string | undefined;
```

Default collapsed-comment icon: an `<svg viewBox=...>` string or a text
symbol (e.g. an emoji). Used by every comment that has no own
`style.iconSymbol`, so it isn't repeated in each annotation. Defaults to
the built-in SVG icon. May be a function to pick the icon per comment;
return undefined for the built-in one.

---

### detectMargin

```ts
detectMargin: number;
```

The margin in which the Texts are detected when looking for magnet points

---

### editButtonIcon

```ts
editButtonIcon: string;
```

SVG icon for the edit button in text editor
Should be a complete SVG string (e.g., '<svg>...</svg>')

---

### isEditable()

```ts
isEditable: (annotation) => boolean;
```

Called to decide whether an annotation can be dragged, resized, restyled,
text-edited, deleted, or re-linked. Defaults to always `true`. Selection
(click to highlight, `getSelectedAnnotations()`) is unaffected - a
non-editable annotation stays fully selectable, just not mutable.

Keep this cheap and synchronous - it can run once per affected
annotation on every relevant edit attempt. To react to a change that
isn't reflected in the annotation's own data (e.g. a host-side
"read-only mode" toggle), call `control.setOptions({ isEditable })`
again with a new function reference - passing the same reference is a
no-op.

#### Parameters

##### annotation

[`Annotation`](Annotation.md)

#### Returns

`boolean`

---

### isVisible()

```ts
isVisible: (annotation) => boolean;
```

Called to decide whether an annotation is rendered (including in SVG
export) and hit-testable (hover/select/drag via the mouse). Defaults to
always `true`. A hidden annotation stays fully present in
`getAnnotations()`, `getAnnotation()`, and `getSelectedAnnotations()` -
visibility only controls what's drawn and clickable, not data access.

Keep this cheap and synchronous - it can run once per annotation on
every render pass while the view is changing (drag, pan, zoom). Same
reactivity note as `isEditable` applies to changing this after the fact.

#### Parameters

##### annotation

[`Annotation`](Annotation.md)

#### Returns

`boolean`

---

### magnetHandleRadius

```ts
magnetHandleRadius: number;
```

Display size of the magnet point

---

### magnetRadius

```ts
magnetRadius: number;
```

The radius in which arrows are attracted

---

### maxArrowHeight

```ts
maxArrowHeight: number;
```

Maximum height of the arrow in units

---

### minArrowHeight

```ts
minArrowHeight: number;
```

Minimum height of the arrow in units

---

### minReadableFontSize

```ts
minReadableFontSize: number;
```

Minimum on-screen font size, in pixels, for a scalable (non-fixedSize)
Text annotation's content or author line to actually be rendered.
Below this, the text is skipped entirely (the box/background still
renders) - avoids illegible sub-pixel text and the layout work that
produces it. Ignored for `fixedSize` text (its on-screen size never
shrinks with zoom) and during SVG/PNG export (export always renders
in full, same as viewport culling). Set to 0 to disable.

---

### onTargetRemoved()?

```ts
optional onTargetRemoved: (comment) => TargetRemovedAction;
```

Called when the node, edge or annotation a comment points at is removed,
to decide what happens to the comment: `'delete'` removes it with its
connector, `'detach'` keeps it and frees the connector end (an `unlink`
event is emitted). Unlike `canDetach`, it does not affect dragging, so
a comment can be undraggable yet survive its target being removed
(e.g. comments on groups that get recreated).

Defaults to `canDetach(comment) ? 'detach' : 'delete'`.

Keep this cheap and synchronous. Same reactivity note as `isEditable`.

#### Parameters

##### comment

[`Comment`](../interfaces/Comment.md)

#### Returns

[`TargetRemovedAction`](TargetRemovedAction.md)

---

### sendButtonIcon

```ts
sendButtonIcon: string;
```

SVG icon for the send button in text editor
Should be a complete SVG string (e.g., '<svg>...</svg>')

---

### showEditButton

```ts
showEditButton: boolean;
```

Show edit button in text editor

---

### showSendButton

```ts
showSendButton: boolean;
```

Show send button in text editor

---

### textPlaceholder

```ts
textPlaceholder: string;
```

Placeholder for the text input
