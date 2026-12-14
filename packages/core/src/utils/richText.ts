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

const NBSP = "\u00a0";
/** Characters that may end a bare URL match without belonging to it when
 * they are really the closing marker of an enclosing format. */
const TRAILING_MARKER_CHARS = /[*_~]+$/;

export function parseRichText(text: string): ParsedRichText {
  if (!text || (!/[*_~\\]/.test(text) && !text.includes("]("))) {
    return {
      plain: text,
      flags: new Uint8Array(text.length),
      used: 0,
      links: []
    };
  }

  // Positions inside bare URLs never start a marker. Trailing marker
  // characters are left out of the protected range so that `**see
  // https://x.com**` still closes its bold.
  const protectedAt = new Uint8Array(text.length);
  const urls = createUrlPattern();
  let um: RegExpExecArray | null;
  while ((um = urls.exec(text)) !== null) {
    const trimmed = um[0].replace(TRAILING_MARKER_CHARS, "");
    protectedAt.fill(1, um.index, um.index + trimmed.length);
  }

  // Markdown links: the label is parsed like ordinary text (so it can
  // carry formatting), `](url)` is skipped and reported as a link range.
  const mdByStart = new Map<
    number,
    { labelEnd: number; end: number; href: string }
  >();
  const md = createMarkdownLinkPattern();
  let mm: RegExpExecArray | null;
  while ((mm = md.exec(text)) !== null) {
    if (protectedAt[mm.index]) continue;
    mdByStart.set(mm.index, {
      labelEnd: mm.index + 1 + mm[1].length,
      end: mm.index + mm[0].length,
      href: mm[2]
    });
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
          i += str.length;
          continue;
        }
      } else if (
        !isSpace(text[i + str.length]) &&
        hasCloser(flag, i + str.length)
      ) {
        active |= flag;
        used |= flag;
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
  return { plain, flags: Uint8Array.from(flags), used, links };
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

/** Length of the run of `ch` starting at `from` and going in `dir`. */
function runLength(
  text: string,
  from: number,
  dir: 1 | -1,
  ch: string,
  limit: number
): number {
  let n = 0;
  for (let k = from; k >= 0 && k < text.length && n < limit; k += dir) {
    if (text[k] !== ch) break;
    n++;
  }
  return n;
}

/** Do runs of marker characters of length `before`/`after` contain a
 * `marker` of its own? `*` is shared by bold (`**`) and italic (`*`), so an
 * italic marker only counts when the star run is odd (`**x**` is bold only,
 * `***x***` is bold + italic). */
function hasMarker(marker: string, before: number, after: number): boolean {
  return marker.length === 1
    ? before % 2 === 1 && after % 2 === 1
    : before >= marker.length && after >= marker.length;
}

/**
 * Toggles `format` around the `[start, end)` selection of `text`: if the
 * selection is already wrapped in that format's marker it is unwrapped,
 * otherwise wrapped. Returns the replacement text and the new selection.
 * Spaces/tabs at the edges of the selection are kept outside the markers
 * (a space-padded marker would not parse). With an empty selection it
 * inserts an empty marker pair and places the caret between the markers.
 */
export function toggleFormat(
  text: string,
  start: number,
  end: number,
  format: RichFormat
): { text: string; start: number; end: number } {
  const marker = FORMAT_MARKERS[format];
  const len = marker.length;
  const ch = marker[0];

  if (end > start) {
    const raw = text.slice(start, end);
    const lead = raw.length - raw.replace(/^[ \t]+/, "").length;
    const trail = raw.length - raw.replace(/[ \t]+$/, "").length;
    // Nothing but spaces selected: nothing to format.
    if (lead >= raw.length) return { text, start, end };
    start += lead;
    end -= trail;
  }
  const selected = text.slice(start, end);

  // Already wrapped just outside the selection: unwrap.
  if (
    end > start &&
    hasMarker(
      marker,
      runLength(text, start - 1, -1, ch, Infinity),
      runLength(text, end, 1, ch, Infinity)
    )
  ) {
    return {
      text: text.slice(0, start - len) + selected + text.slice(end + len),
      start: start - len,
      end: end - len
    };
  }
  // Selection itself includes the markers: unwrap.
  if (selected.length >= len * 2) {
    const before = runLength(selected, 0, 1, ch, Infinity);
    const after = runLength(selected, selected.length - 1, -1, ch, Infinity);
    if (before + after < selected.length && hasMarker(marker, before, after)) {
      return {
        text:
          text.slice(0, start) +
          selected.slice(len, selected.length - len) +
          text.slice(end),
        start,
        end: end - len * 2
      };
    }
  }
  return {
    text: text.slice(0, start) + marker + selected + marker + text.slice(end),
    start: start + len,
    end: end + len
  };
}
