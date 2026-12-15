import { createMarkdownLinkPattern, createUrlPattern } from "./rendering";

/**
 * Inline rich-text markup for text annotations. The content stays a plain
 * string (so it serializes, diffs and round-trips like before); formatting
 * is written with lightweight markers, in the same spirit as the
 * `[label](url)` links:
 *
 *   **bold**   *italic*   __underline__   ~~strikethrough~~
 *
 * Markers can be nested/combined (`***bold italic***`). A marker only counts
 * when it has a matching closer later in the text, the text right after the
 * opener and right before the closer is not whitespace, and it is not inside
 * a URL - everything else stays literal (`2 * 3`, `snake__case x`, ...).
 * A backslash escapes the next marker character: `\\*\\*` shows `**`.
 */

export const FORMAT_BOLD = 1;
export const FORMAT_ITALIC = 2;
export const FORMAT_UNDERLINE = 4;
export const FORMAT_STRIKE = 8;

export type RichFormat =
  | typeof FORMAT_BOLD
  | typeof FORMAT_ITALIC
  | typeof FORMAT_UNDERLINE
  | typeof FORMAT_STRIKE;

/** Marker string for each format flag. */
export const FORMAT_MARKERS: Record<RichFormat, string> = {
  [FORMAT_BOLD]: "**",
  [FORMAT_ITALIC]: "*",
  [FORMAT_UNDERLINE]: "__",
  [FORMAT_STRIKE]: "~~"
};

const MARKERS: Array<[string, number]> = [
  ["**", FORMAT_BOLD],
  ["__", FORMAT_UNDERLINE],
  ["~~", FORMAT_STRIKE],
  ["*", FORMAT_ITALIC]
];

export interface ParsedRichText {
  /** The text with all (effective) markers removed. */
  plain: string;
  /** One bit mask of FORMAT_* flags per UTF-16 unit of `plain`. */
  flags: Uint8Array;
  /** OR of every flag used - 0 when the text has no formatting at all. */
  used: number;
  /** Markdown `[label](url)` links, as ranges of `plain` (label only). */
  links: RichLink[];
  /** Only with `detail`: the marker tokens that took effect. */
  tokens?: RichToken[];
  /** Only with `detail`: for each index of the raw text (and its end), the
   * index of `plain` at that point. */
  rawToPlain?: Int32Array;
}

export interface RichRun {
  text: string;
  flags: number;
}

// Spaces/tabs next to a marker make it literal (`2 * 3 * 4`), but a line
// break doesn't: a selection spanning whole lines is wrapped as
// `**a\nb\n**`, with the markers right at a line break.
const isSpace = (c: string | undefined) =>
  c === undefined || (c !== "\n" && c !== "\r" && /\s/.test(c));

/** `\` escapes the next character when that is a marker character (or
 * another `\`), so `\*\*` renders a literal `**`. Before any other
 * character the backslash stays literal (`C:\temp`). */
const isEscapable = (c: string | undefined) =>
  c === "*" || c === "_" || c === "~" || c === "\\";

function markerAt(text: string, i: number): [string, number] | null {
  for (const m of MARKERS) if (text.startsWith(m[0], i)) return m;
  return null;
}

/** A markdown `[label](url)` link, as a range of the parsed plain text. */
export interface RichLink {
  start: number;
  end: number;
  href: string;
}

const NBSP = " ";
/** Trailing run of a bare URL match that may hold the closing marker of an
 * enclosing format (`**see https://x.com**.`): marker characters plus the
 * punctuation that commonly follows a URL. */
const URL_TAIL = /[*_~.,;:!?'"]+$/;

/** One marker token that opened or closed a format. */
export interface RichToken {
  pos: number;
  len: number;
  flag: number;
  open: boolean;
}

export function parseRichText(text: string, detail = false): ParsedRichText {
  if (!text || (!/[*_~\\]/.test(text) && !text.includes("]("))) {
    const out: ParsedRichText = {
      plain: text,
      flags: new Uint8Array(text.length),
      used: 0,
      links: []
    };
    if (detail) {
      out.tokens = [];
      out.rawToPlain = Int32Array.from(
        { length: text.length + 1 },
        (_, k) => k
      );
    }
    return out;
  }

  // Positions inside bare URLs never start a marker. The URL's tail (marker
  // characters at its end, e.g. the `**` of `**see https://x.com**.`) is
  // "close only": it may close a format opened before the URL, but never
  // open one, so literal stars in `https://x.com/*_*` stay literal.
  const protectedAt = new Uint8Array(text.length);
  const closeOnlyAt = new Uint8Array(text.length);

  // Markdown links: the label is parsed like ordinary text (so it can
  // carry formatting), `](url)` is skipped and reported as a link range.
  // The skipped destination is fully protected, so nothing in it can act
  // as (or satisfy) a marker.
  const urlRanges: Array<[number, number]> = [];
  const urls = createUrlPattern();
  let um: RegExpExecArray | null;
  while ((um = urls.exec(text)) !== null) {
    urlRanges.push([um.index, um.index + um[0].length]);
  }
  const mdByStart = new Map<
    number,
    { labelEnd: number; end: number; href: string }
  >();
  const md = createMarkdownLinkPattern();
  let mm: RegExpExecArray | null;
  while ((mm = md.exec(text)) !== null) {
    // A link that starts inside a bare URL is just part of that URL.
    if (urlRanges.some(([from, to]) => from < mm!.index && mm!.index < to))
      continue;
    const labelEnd = mm.index + 1 + mm[1].length;
    mdByStart.set(mm.index, {
      labelEnd,
      end: mm.index + mm[0].length,
      href: mm[2]
    });
  }

  // Positions inside bare URLs never start a marker. The URL's tail (marker
  // characters at its end, e.g. the `**` of `**see https://x.com**.`) is
  // "close only": it may close a format opened before the URL, but never
  // open one, so literal stars in `https://x.com/*_*` stay literal.
  // A URL inside a link label stops at the label's end.
  for (const [from, rawTo] of urlRanges) {
    let to = rawTo;
    for (const [start, link] of mdByStart) {
      if (from > start && from < link.labelEnd && to > link.labelEnd) {
        to = link.labelEnd;
      }
    }
    const tail = URL_TAIL.exec(text.slice(from, to));
    const firstMarker = tail ? tail[0].search(/[*_~]/) : -1;
    const tailStart =
      tail && firstMarker >= 0 ? from + tail.index + firstMarker : to;
    protectedAt.fill(1, from, tailStart);
    closeOnlyAt.fill(1, tailStart, to);
  }
  for (const link of mdByStart.values()) {
    protectedAt.fill(1, link.labelEnd, link.end);
    closeOnlyAt.fill(0, link.labelEnd, link.end);
  }

  // One tokenisation pass: where every marker token sits, and - per
  // format - the positions that could close it. Keeps opener lookups O(log n)
  // instead of rescanning the remaining text for each opener.
  const closers = new Map<number, number[]>();
  for (let k = 0; k < text.length;) {
    if (!protectedAt[k] && text[k] === "\\" && isEscapable(text[k + 1])) {
      k += 2;
      continue;
    }
    const t = protectedAt[k] ? null : markerAt(text, k);
    if (!t) {
      k++;
      continue;
    }
    if (!isSpace(text[k - 1])) {
      const list = closers.get(t[1]) ?? [];
      list.push(k);
      closers.set(t[1], list);
    }
    k += t[0].length;
  }
  /** Is there a valid closer strictly after `from`? */
  const hasCloser = (flag: number, from: number): boolean => {
    const list = closers.get(flag);
    if (!list) return false;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid] > from) hi = mid;
      else lo = mid + 1;
    }
    return lo < list.length;
  };

  const flags: number[] = [];
  const links: RichLink[] = [];
  const tokens: RichToken[] | undefined = detail ? [] : undefined;
  const rawToPlain = detail
    ? new Int32Array(text.length + 1).fill(-1)
    : undefined;
  let plain = "";
  let active = 0;
  let used = 0;
  let pending: { labelEnd: number; end: number; href: string } | null = null;
  let pendingStart = 0;
  let lastWasGlue = false;

  const emit = (ch: string) => {
    // Inside a link label, whitespace is glued (non-breaking) so the whole
    // label wraps as one unit, and runs of it collapse to one.
    if (pending && /\s/.test(ch)) {
      if (lastWasGlue) return;
      lastWasGlue = true;
      plain += NBSP;
    } else {
      lastWasGlue = false;
      plain += ch;
    }
    flags.push(active);
  };

  let i = 0;
  while (i < text.length) {
    if (rawToPlain) rawToPlain[i] = plain.length;
    if (pending && i >= pending.labelEnd) {
      links.push({
        start: pendingStart,
        end: plain.length,
        href: pending.href
      });
      i = pending.end;
      pending = null;
      continue;
    }
    if (!pending && !protectedAt[i] && mdByStart.has(i)) {
      pending = mdByStart.get(i)!;
      pendingStart = plain.length;
      lastWasGlue = false;
      i++; // the "["
      continue;
    }
    if (!protectedAt[i] && text[i] === "\\" && isEscapable(text[i + 1])) {
      emit(text[i + 1]);
      i += 2;
      continue;
    }
    const m = protectedAt[i] ? null : markerAt(text, i);
    if (m) {
      const [str, flag] = m;
      if (active & flag) {
        // Closer: only if preceded by a non-space (else keep literal).
        if (!isSpace(text[i - 1])) {
          active &= ~flag;
          tokens?.push({ pos: i, len: str.length, flag, open: false });
          i += str.length;
          continue;
        }
      } else if (
        !closeOnlyAt[i] &&
        !isSpace(text[i + str.length]) &&
        hasCloser(flag, i + str.length)
      ) {
        active |= flag;
        used |= flag;
        tokens?.push({ pos: i, len: str.length, flag, open: true });
        i += str.length;
        continue;
      }
      // Literal marker characters.
      for (let k = 0; k < str.length; k++) emit(str[k]);
      i += str.length;
      continue;
    }
    emit(text[i]);
    i++;
  }
  if (pending) {
    links.push({ start: pendingStart, end: plain.length, href: pending.href });
  }
  const out: ParsedRichText = {
    plain,
    flags: Uint8Array.from(flags),
    used,
    links
  };
  if (rawToPlain && tokens) {
    rawToPlain[text.length] = plain.length;
    // Raw indices consumed without emitting (markers, escapes, link syntax)
    // sit at the plain position where they were consumed.
    for (let k = 1; k <= text.length; k++) {
      if (rawToPlain[k] === -1) rawToPlain[k] = rawToPlain[k - 1];
    }
    out.tokens = tokens;
    out.rawToPlain = rawToPlain;
  }
  return out;
}

/** Splits `plain[start, end)` into runs of identical formatting. */
export function splitRuns(
  plain: string,
  flags: Uint8Array,
  start: number,
  end: number
): RichRun[] {
  const runs: RichRun[] = [];
  let runStart = start;
  for (let i = start + 1; i <= end; i++) {
    if (i === end || flags[i] !== flags[runStart]) {
      runs.push({ text: plain.slice(runStart, i), flags: flags[runStart] });
      runStart = i;
    }
  }
  return runs;
}

const isBlank = (c: string | undefined) => c === " " || c === "\t";

interface Edit {
  /** Replace [from, to) with `insert` (a deletion has empty `insert`). */
  from: number;
  to: number;
  insert: string;
}

type Selection = { text: string; start: number; end: number };

/**
 * Toggles `format` over the `[start, end)` selection of `text` without
 * changing the visible text: the format is switched on for the whole
 * selection unless all of it already has it, in which case it's switched
 * off. Existing markers of that format are merged or split as needed
 * (`**hello world**` + bold on `world` -> `**hello** world`;
 * `*a*b` + italic on `b` -> `*ab*`). Spaces/tabs at the edges of the
 * selection stay outside the markers. With an empty selection inside a
 * run of that format, the format is removed from the whole run; otherwise
 * it inserts an empty marker pair (or removes one the caret sits in). If
 * the edit can't be done safely the text is returned unchanged.
 */
export function toggleFormat(
  text: string,
  start: number,
  end: number,
  format: RichFormat
): Selection {
  return end <= start
    ? toggleAtCaret(text, start, end, format)
    : toggleSelection(text, start, end, format);
}

/** `toggleFormat` with an empty selection (`start` is the caret). */
function toggleAtCaret(
  text: string,
  start: number,
  end: number,
  format: RichFormat
): Selection {
  const marker = FORMAT_MARKERS[format];
  const len = marker.length;

  // Caret between an empty pair (`*|*`): remove the pair.
  if (
    text.slice(start - len, start) === marker &&
    text.slice(end, end + len) === marker
  ) {
    return {
      text: text.slice(0, start - len) + text.slice(end + len),
      start: start - len,
      end: end - len
    };
  }

  const base = parseRichText(text, true);
  const unwrapped = unwrapRunAt(text, base, start, format);
  if (unwrapped) return unwrapped;

  // Insert an empty pair - unless it would fuse with neighbouring marker
  // characters (`*hello*` + italic gives `*hello**`, read as bold). Check
  // by typing a character into the pair and re-parsing.
  const before = text.slice(0, start);
  const after = text.slice(end);
  const typed = parseRichText(before + marker + "x" + marker + after);
  const at = base.rawToPlain![start];
  const ok =
    typed.plain === base.plain.slice(0, at) + "x" + base.plain.slice(at) &&
    (typed.flags[at] & format) !== 0;
  if (!ok) return { text, start, end };
  return {
    text: before + marker + marker + after,
    start: start + len,
    end: end + len
  };
}

/**
 * Caret inside a run of `format` (`*hel|lo*`): removes the format from that
 * whole run by dropping its opener and closer. Returns `null` when the caret
 * isn't in such a run, or when dropping them would re-pair other markers and
 * change the visible text.
 */
function unwrapRunAt(
  text: string,
  base: ParsedRichText,
  caret: number,
  format: RichFormat
): Selection | null {
  const tokens = base.tokens!;
  let open: RichToken | null = null;
  for (const token of tokens) {
    if (token.flag !== format) continue;
    if (open && !token.open && open.pos + open.len <= caret) {
      if (token.pos < caret) {
        open = null;
        continue;
      }
      const unwrapped =
        text.slice(0, open.pos) +
        text.slice(open.pos + open.len, token.pos) +
        text.slice(token.pos + token.len);
      if (parseRichText(unwrapped).plain !== base.plain) return null;
      const at = caret - open.len;
      return { text: unwrapped, start: at, end: at };
    }
    open = token.open ? token : null;
  }
  return null;
}

/** `toggleFormat` with a non-empty selection. */
function toggleSelection(
  text: string,
  start: number,
  end: number,
  format: RichFormat
): Selection {
  const unchanged = { text, start, end };
  const before = parseRichText(text, true);
  const tokens = before.tokens!;
  const map = before.rawToPlain!;

  // The selection never starts/ends inside a marker token or in edge blanks.
  for (const t of tokens) {
    if (start > t.pos && start < t.pos + t.len) start = t.pos + t.len;
    if (end > t.pos && end < t.pos + t.len) end = t.pos;
  }
  while (start < end && isBlank(text[start])) start++;
  while (end > start && isBlank(text[end - 1])) end--;
  if (end <= start) return unchanged;

  const plainStart = map[start];
  const plainEnd = map[end];
  if (plainEnd <= plainStart) return unchanged;
  const turnOn = !hasFormatThroughout(
    before.flags,
    plainStart,
    plainEnd,
    format
  );
  const activeAtStart = isActiveAt(tokens, start, format);
  const activeAtEnd = isActiveAt(tokens, end, format);

  // Tokens of this format inside the selection always go.
  const removed = new Set<RichToken>();
  const edits: Edit[] = [];
  for (const t of tokens) {
    if (t.flag === format && t.pos >= start && t.pos + t.len <= end) {
      removed.add(t);
      edits.push(deletion(t));
    }
  }

  // Switching on: open at the start and close at the end, where the format
  // isn't already active. Switching off: the reverse, where it is.
  if (activeAtStart !== turnOn) {
    edits.push(placeMarker(text, tokens, removed, start, turnOn, format));
  }
  if (activeAtEnd !== turnOn) {
    edits.push(placeMarker(text, tokens, removed, end, !turnOn, format));
  }

  const result = applyEdits(text, edits);

  // Safety net: the visible text must not change, and only the selection's
  // format may differ.
  const after = parseRichText(result);
  const expected = { plainStart, plainEnd, format, turnOn };
  if (!onlySelectionChanged(before, after, expected)) return unchanged;
  return {
    text: result,
    start: shiftPosition(edits, start, false),
    end: shiftPosition(edits, end, true)
  };
}

/** Whether every plain character in `[from, to)` has `format`. */
function hasFormatThroughout(
  flags: Uint8Array,
  from: number,
  to: number,
  format: RichFormat
): boolean {
  for (let k = from; k < to; k++) if (!(flags[k] & format)) return false;
  return true;
}

/** Whether `format` is open at raw position `pos`: the last token of that
 * format ending at or before `pos` is an opener. */
function isActiveAt(
  tokens: RichToken[],
  pos: number,
  format: RichFormat
): boolean {
  let active = false;
  for (const t of tokens) {
    if (t.flag === format && t.pos + t.len <= pos) active = t.open;
  }
  return active;
}

function deletion(token: RichToken): Edit {
  return { from: token.pos, to: token.pos + token.len, insert: "" };
}

/** The first token not in `removed` ending (`atEnd`) or starting at `at`. */
function liveTokenAt(
  tokens: RichToken[],
  removed: Set<RichToken>,
  at: number,
  atEnd: boolean
): RichToken | null {
  for (const t of tokens) {
    if ((atEnd ? t.pos + t.len : t.pos) === at && !removed.has(t)) return t;
  }
  return null;
}

/**
 * A token of `format` facing the other way (`open` false finds an opener),
 * among the run of live tokens touching `pos`: first the ones ending there,
 * walking backwards, then the ones starting there, walking forwards.
 */
function findCancelling(
  tokens: RichToken[],
  removed: Set<RichToken>,
  pos: number,
  open: boolean,
  format: RichFormat
): RichToken | null {
  for (let at = pos, t; (t = liveTokenAt(tokens, removed, at, true));) {
    if (t.flag === format && t.open !== open) return t;
    at = t.pos;
  }
  for (let at = pos, t; (t = liveTokenAt(tokens, removed, at, false));) {
    if (t.flag === format && t.open !== open) return t;
    at = t.pos + t.len;
  }
  return null;
}

/**
 * The edit adding an opener/closer of `format` at `pos` - or, when an
 * adjacent token of that format would cancel/merge with it, the edit
 * dropping that token instead (which is then added to `removed`).
 */
function placeMarker(
  text: string,
  tokens: RichToken[],
  removed: Set<RichToken>,
  pos: number,
  open: boolean,
  format: RichFormat
): Edit {
  const cancel = findCancelling(tokens, removed, pos, open, format);
  if (cancel) {
    removed.add(cancel);
    return deletion(cancel);
  }
  // A closer can't follow a space and an opener can't precede one.
  let at = pos;
  if (open) while (isBlank(text[at])) at++;
  else while (isBlank(text[at - 1])) at--;
  return { from: at, to: at, insert: FORMAT_MARKERS[format] };
}

function compareEditsBackToFront(a: Edit, b: Edit): number {
  return b.from - a.from || b.to - a.to;
}

/** Applies `edits` (positions in the original `text`) back to front. */
function applyEdits(text: string, edits: Edit[]): string {
  let result = text;
  for (const e of edits.slice().sort(compareEditsBackToFront)) {
    result = result.slice(0, e.from) + e.insert + result.slice(e.to);
  }
  return result;
}

/** Where position `pos` of the original text ends up after `edits`. An
 * insertion exactly at `pos` moves a start (`isEnd` false) past it, but
 * leaves an end before it. */
function shiftPosition(edits: Edit[], pos: number, isEnd: boolean): number {
  let delta = 0;
  for (const e of edits) {
    if (e.insert) {
      if (isEnd ? e.from < pos : e.from <= pos) delta += e.insert.length;
    } else if (e.to <= pos) delta += e.from - e.to;
    else if (e.from < pos) delta += e.from - pos;
  }
  return pos + delta;
}

/**
 * Whether `after` shows the same text as `before`, with `format` switched
 * on (`turnOn`) or off over plain `[plainStart, plainEnd)` and every other
 * character's format unchanged.
 */
function onlySelectionChanged(
  before: ParsedRichText,
  after: ParsedRichText,
  expected: {
    plainStart: number;
    plainEnd: number;
    format: RichFormat;
    turnOn: boolean;
  }
): boolean {
  const { plainStart, plainEnd, format, turnOn } = expected;
  if (after.plain !== before.plain) return false;
  for (let k = 0; k < after.flags.length; k++) {
    const inSelection = k >= plainStart && k < plainEnd;
    // Blanks next to the selection may move in or out of a run (markers
    // can't touch a space); that's invisible apart from underline/strike.
    if (!inSelection && isBlank(after.plain[k])) continue;
    let flags = before.flags[k];
    if (inSelection) flags = turnOn ? flags | format : flags & ~format;
    if (after.flags[k] !== flags) return false;
  }
  return true;
}
