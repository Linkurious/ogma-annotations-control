import { createUrlPattern } from "./rendering";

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

export function parseRichText(text: string): ParsedRichText {
  if (!text || !/[*_~\\]/.test(text)) {
    return { plain: text, flags: new Uint8Array(text.length), used: 0 };
  }

  // Positions inside bare URLs never start a marker.
  const protectedAt = new Uint8Array(text.length);
  const urls = createUrlPattern();
  let um: RegExpExecArray | null;
  while ((um = urls.exec(text)) !== null) {
    protectedAt.fill(1, um.index, um.index + um[0].length);
  }

  const hasCloser = (marker: [string, number], from: number): boolean => {
    let k = from;
    while (k < text.length) {
      if (!protectedAt[k] && text[k] === "\\" && isEscapable(text[k + 1])) {
        k += 2;
        continue;
      }
      const t = protectedAt[k] ? null : markerAt(text, k);
      if (t) {
        if (t[1] === marker[1] && !isSpace(text[k - 1]) && k > from) {
          return true;
        }
        k += t[0].length;
      } else k++;
    }
    return false;
  };

  const flags: number[] = [];
  let plain = "";
  let active = 0;
  let used = 0;
  let i = 0;
  while (i < text.length) {
    if (!protectedAt[i] && text[i] === "\\" && isEscapable(text[i + 1])) {
      plain += text[i + 1];
      flags.push(active);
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
        hasCloser(m, i + str.length)
      ) {
        active |= flag;
        used |= flag;
        i += str.length;
        continue;
      }
      // Literal marker characters.
      for (let k = 0; k < str.length; k++) {
        plain += str[k];
        flags.push(active);
      }
      i += str.length;
      continue;
    }
    plain += text[i];
    flags.push(active);
    i++;
  }
  return { plain, flags: Uint8Array.from(flags), used };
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

/**
 * Toggles `format` around the `[start, end)` selection of `text`: if the
 * selection is already wrapped in that format's marker it is unwrapped,
 * otherwise wrapped. Returns the replacement text and the new selection.
 * With an empty selection it inserts an empty marker pair and places the
 * caret between the two markers.
 */
export function toggleFormat(
  text: string,
  start: number,
  end: number,
  format: RichFormat
): { text: string; start: number; end: number } {
  const marker = FORMAT_MARKERS[format];
  const len = marker.length;
  const selected = text.slice(start, end);

  // Already wrapped just outside the selection: unwrap.
  if (
    text.slice(start - len, start) === marker &&
    text.slice(end, end + len) === marker
  ) {
    return {
      text: text.slice(0, start - len) + selected + text.slice(end + len),
      start: start - len,
      end: end - len
    };
  }
  // Selection itself includes the markers: unwrap.
  if (
    selected.length >= len * 2 &&
    selected.startsWith(marker) &&
    selected.endsWith(marker)
  ) {
    return {
      text:
        text.slice(0, start) +
        selected.slice(len, selected.length - len) +
        text.slice(end),
      start,
      end: end - len * 2
    };
  }
  return {
    text: text.slice(0, start) + marker + selected + marker + text.slice(end),
    start: start + len,
    end: end + len
  };
}
