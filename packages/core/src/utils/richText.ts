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

const isWordChar = (c: string | undefined) =>
  c !== undefined && /[\p{L}\p{N}]/u.test(c);

/** `__` inside a word (`snake__case__name`) is not underline, as in
 * markdown: an opener can't follow a letter/digit and a closer can't be
 * followed by one. `*`, `**` and `~~` may still act inside words. */
const blockedIntraword = (
  text: string,
  i: number,
  len: number,
  flag: number,
  open: boolean
) =>
  flag === FORMAT_UNDERLINE && isWordChar(open ? text[i - 1] : text[i + len]);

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

const NBSP = "\u00a0";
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

/** A markdown link found in the raw text: `[` at its start key, the label
 * ends at `labelEnd` (the `]`), the whole `[label](href)` at `end`. */
interface MarkdownLinkSpan {
  labelEnd: number;
  end: number;
  href: string;
}

// Rendering and the auto-fit bisection parse the same content many times
// per frame; the plain parse is pure, so keep the latest few results.
// Callers must treat the result as read-only.
const PARSE_CACHE_SIZE = 32;
const parseCache = new Map<string, ParsedRichText>();

export function parseRichText(text: string, detail = false): ParsedRichText {
  if (detail) return parseUncached(text, true);
  let parsed = parseCache.get(text);
  if (!parsed) {
    parsed = parseUncached(text, false);
    if (parseCache.size >= PARSE_CACHE_SIZE) {
      parseCache.delete(parseCache.keys().next().value!);
    }
    parseCache.set(text, parsed);
  }
  return parsed;
}

function parseUncached(text: string, detail: boolean): ParsedRichText {
  if (!text || (!/[*_~\\]/.test(text) && !text.includes("]("))) {
    return unformatted(text, detail);
  }

  const urlRanges = findUrlRanges(text);
  const linksByStart = findMarkdownLinks(text, urlRanges);
  const { protectedAt, closeOnlyAt } = protectRanges(
    text,
    urlRanges,
    linksByStart
  );
  const closers = findClosers(text, protectedAt);

  const out = new PlainTextBuilder(text.length, detail);
  let link: MarkdownLinkSpan | null = null;
  let i = 0;
  while (i < text.length) {
    out.mark(i);
    if (link && i >= link.labelEnd) {
      out.endLink(link.href);
      i = link.end;
      link = null;
      continue;
    }
    if (!link && !protectedAt[i] && linksByStart.has(i)) {
      link = linksByStart.get(i)!;
      out.startLink();
      i++; // the "["
      continue;
    }
    if (isEscapeAt(text, i, protectedAt)) {
      out.emit(text[i + 1]);
      i += 2;
      continue;
    }
    const m = protectedAt[i] ? null : markerAt(text, i);
    if (!m) {
      out.emit(text[i]);
      i++;
      continue;
    }
    const [str, flag] = m;
    if (out.active & flag) {
      // Closer: only if preceded by a non-space (else keep literal).
      if (
        !isSpace(text[i - 1]) &&
        !blockedIntraword(text, i, str.length, flag, false)
      ) {
        out.toggle(i, str.length, flag, false);
        i += str.length;
        continue;
      }
    } else if (
      !closeOnlyAt[i] &&
      !isSpace(text[i + str.length]) &&
      !blockedIntraword(text, i, str.length, flag, true) &&
      hasCloserAfter(closers, flag, i + str.length)
    ) {
      out.toggle(i, str.length, flag, true);
      i += str.length;
      continue;
    }
    // Literal marker characters.
    for (let k = 0; k < str.length; k++) out.emit(str[k]);
    i += str.length;
  }
  if (link) out.endLink(link.href);
  return out.result();
}

/** The parse result of a text without any markup. */
function unformatted(text: string, detail: boolean): ParsedRichText {
  const out: ParsedRichText = {
    plain: text,
    flags: new Uint8Array(text.length),
    used: 0,
    links: []
  };
  if (detail) {
    const rawToPlain = new Int32Array(text.length + 1);
    for (let k = 0; k <= text.length; k++) rawToPlain[k] = k;
    out.tokens = [];
    out.rawToPlain = rawToPlain;
  }
  return out;
}

/** `[from, to)` of every bare URL in `text`. */
function findUrlRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const urls = createUrlPattern();
  let m: RegExpExecArray | null;
  while ((m = urls.exec(text)) !== null) {
    ranges.push([m.index, m.index + m[0].length]);
  }
  return ranges;
}

function isStrictlyInside(
  ranges: Array<[number, number]>,
  pos: number
): boolean {
  for (const [from, to] of ranges) if (from < pos && pos < to) return true;
  return false;
}

/** Markdown `[label](url)` links by the position of their `[`. A link that
 * starts inside a bare URL is just part of that URL. */
function findMarkdownLinks(
  text: string,
  urlRanges: Array<[number, number]>
): Map<number, MarkdownLinkSpan> {
  const links = new Map<number, MarkdownLinkSpan>();
  const md = createMarkdownLinkPattern();
  let m: RegExpExecArray | null;
  while ((m = md.exec(text)) !== null) {
    if (isStrictlyInside(urlRanges, m.index)) continue;
    links.set(m.index, {
      labelEnd: m.index + 1 + m[1].length,
      end: m.index + m[0].length,
      href: m[2]
    });
  }
  return links;
}

/**
 * Where markers may not act. Positions inside bare URLs never start a
 * marker. A URL's tail (marker characters at its end, e.g. the `**` of
 * `**see https://x.com**.`) is "close only": it may close a format opened
 * before the URL, but never open one, so literal stars in
 * `https://x.com/*_*` stay literal. A URL inside a link label stops at the
 * label's end. A link's `](url)` destination is fully protected, so
 * nothing in it can act as (or satisfy) a marker; its label is parsed like
 * ordinary text.
 */
function protectRanges(
  text: string,
  urlRanges: Array<[number, number]>,
  linksByStart: Map<number, MarkdownLinkSpan>
): { protectedAt: Uint8Array; closeOnlyAt: Uint8Array } {
  const protectedAt = new Uint8Array(text.length);
  const closeOnlyAt = new Uint8Array(text.length);
  for (const [from, urlEnd] of urlRanges) {
    let to = urlEnd;
    for (const [start, link] of linksByStart) {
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
  for (const link of linksByStart.values()) {
    protectedAt.fill(1, link.labelEnd, link.end);
    closeOnlyAt.fill(0, link.labelEnd, link.end);
  }
  return { protectedAt, closeOnlyAt };
}

/** Whether `text[i]` is a `\` escaping the next character. */
function isEscapeAt(text: string, i: number, protectedAt: Uint8Array) {
  return !protectedAt[i] && text[i] === "\\" && isEscapable(text[i + 1]);
}

/**
 * One tokenisation pass: for each format, the ascending positions of the
 * marker tokens that could close it (not after a space). Lets an opener
 * check for a closer in O(log n) instead of rescanning the rest of the text.
 */
function findClosers(
  text: string,
  protectedAt: Uint8Array
): Map<number, number[]> {
  const closers = new Map<number, number[]>();
  for (let k = 0; k < text.length;) {
    if (isEscapeAt(text, k, protectedAt)) {
      k += 2;
      continue;
    }
    const m = protectedAt[k] ? null : markerAt(text, k);
    if (!m) {
      k++;
      continue;
    }
    if (
      !isSpace(text[k - 1]) &&
      !blockedIntraword(text, k, m[0].length, m[1], false)
    ) {
      const list = closers.get(m[1]);
      if (list) list.push(k);
      else closers.set(m[1], [k]);
    }
    k += m[0].length;
  }
  return closers;
}

/** Whether a closer of `flag` sits strictly after `from` (binary search). */
function hasCloserAfter(
  closers: Map<number, number[]>,
  flag: number,
  from: number
): boolean {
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
}

/** Accumulates the plain text, its flags and links while `parseRichText`
 * walks the raw text. */
class PlainTextBuilder {
  /** Formats open at the current position. */
  public active = 0;
  private plain = "";
  private flags: number[] = [];
  private used = 0;
  private links: RichLink[] = [];
  private tokens: RichToken[] | undefined;
  private rawToPlain: Int32Array | undefined;
  private inLabel = false;
  private labelStart = 0;
  private lastWasGlue = false;

  constructor(
    private rawLength: number,
    detail: boolean
  ) {
    if (detail) {
      this.tokens = [];
      this.rawToPlain = new Int32Array(rawLength + 1).fill(-1);
    }
  }

  /** Records that raw index `i` maps to the current plain position. */
  mark(i: number) {
    if (this.rawToPlain) this.rawToPlain[i] = this.plain.length;
  }

  emit(ch: string) {
    // Inside a link label, whitespace is glued (non-breaking) so the whole
    // label wraps as one unit, and runs of it collapse to one.
    if (this.inLabel && /\s/.test(ch)) {
      if (this.lastWasGlue) return;
      this.lastWasGlue = true;
      this.plain += NBSP;
    } else {
      this.lastWasGlue = false;
      this.plain += ch;
    }
    this.flags.push(this.active);
  }

  /** A marker token at raw `pos` opening (or closing) `flag`. */
  toggle(pos: number, len: number, flag: number, open: boolean) {
    if (open) {
      this.active |= flag;
      this.used |= flag;
    } else {
      this.active &= ~flag;
    }
    this.tokens?.push({ pos, len, flag, open });
  }

  startLink() {
    this.inLabel = true;
    this.labelStart = this.plain.length;
    this.lastWasGlue = false;
  }

  endLink(href: string) {
    this.links.push({ start: this.labelStart, end: this.plain.length, href });
    this.inLabel = false;
  }

  result(): ParsedRichText {
    const out: ParsedRichText = {
      plain: this.plain,
      flags: Uint8Array.from(this.flags),
      used: this.used,
      links: this.links
    };
    if (this.rawToPlain && this.tokens) {
      const map = this.rawToPlain;
      map[this.rawLength] = this.plain.length;
      // Raw indices consumed without emitting (markers, escapes, link
      // syntax) sit at the plain position where they were consumed.
      for (let k = 1; k <= this.rawLength; k++) {
        if (map[k] === -1) map[k] = map[k - 1];
      }
      out.tokens = this.tokens;
      out.rawToPlain = map;
    }
    return out;
  }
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
  // (not when those characters are half of a longer marker: `**|**`).
  if (
    text.slice(start - len, start) === marker &&
    text.slice(end, end + len) === marker &&
    text[start - len - 1] !== marker[0] &&
    text[end + len] !== marker[0]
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
