import { describe, expect, it } from "vitest";
import {
  FORMAT_BOLD,
  FORMAT_ITALIC,
  FORMAT_STRIKE,
  FORMAT_UNDERLINE,
  parseRichText,
  splitRuns,
  toggleFormat
} from "../../src/utils/richText";

describe("parseRichText", () => {
  it("returns plain text untouched", () => {
    const r = parseRichText("hello world");
    expect(r.plain).toBe("hello world");
    expect(r.used).toBe(0);
  });

  it("parses each format", () => {
    const r = parseRichText("a **b** *c* __d__ ~~e~~");
    expect(r.plain).toBe("a b c d e");
    expect(r.flags[2]).toBe(FORMAT_BOLD);
    expect(r.flags[4]).toBe(FORMAT_ITALIC);
    expect(r.flags[6]).toBe(FORMAT_UNDERLINE);
    expect(r.flags[8]).toBe(FORMAT_STRIKE);
    expect(r.flags[1]).toBe(0);
  });

  it("combines nested formats", () => {
    const r = parseRichText("***x***");
    expect(r.plain).toBe("x");
    expect(r.flags[0]).toBe(FORMAT_BOLD | FORMAT_ITALIC);
  });

  it("keeps unmatched or spaced markers literal", () => {
    expect(parseRichText("2 * 3 * 4").plain).toBe("2 * 3 * 4");
    expect(parseRichText("**open").plain).toBe("**open");
    expect(parseRichText("snake__case").plain).toBe("snake__case");
  });

  it("ignores markers inside URLs", () => {
    const text = "see https://x.com/a__b__c ok";
    expect(parseRichText(text).plain).toBe(text);
  });

  it("splits lines into runs", () => {
    const r = parseRichText("ab **cd** ef");
    const runs = splitRuns(r.plain, r.flags, 0, r.plain.length);
    expect(runs.map((x) => x.text)).toEqual(["ab ", "cd", " ef"]);
    expect(runs[1].flags).toBe(FORMAT_BOLD);
  });
});

describe("toggleFormat", () => {
  it("wraps a selection and unwraps it again", () => {
    const wrapped = toggleFormat("hello world", 0, 5, FORMAT_BOLD);
    expect(wrapped.text).toBe("**hello** world");
    expect([wrapped.start, wrapped.end]).toEqual([2, 7]);
    const back = toggleFormat(
      wrapped.text,
      wrapped.start,
      wrapped.end,
      FORMAT_BOLD
    );
    expect(back.text).toBe("hello world");
    expect([back.start, back.end]).toEqual([0, 5]);
  });

  it("puts the caret between markers for an empty selection", () => {
    const r = toggleFormat("ab", 1, 1, FORMAT_ITALIC);
    expect(r.text).toBe("a**b");
    expect(r.start).toBe(2);
  });
});

describe("parseRichText multiline", () => {
  it("formats across lines, including markers at line breaks", () => {
    for (const text of ["**a\nb**", "**a\nb\n**", "**\na\nb**"]) {
      const r = parseRichText(text);
      expect(r.plain.replace(/\n/g, "")).toBe("ab");
      expect(r.used).toBe(FORMAT_BOLD);
      expect(r.flags[r.plain.indexOf("a")]).toBe(FORMAT_BOLD);
      expect(r.flags[r.plain.indexOf("b")]).toBe(FORMAT_BOLD);
    }
  });
});

describe("parseRichText escapes", () => {
  it("backslash makes the next marker character literal", () => {
    expect(parseRichText("\\*\\*hi\\*\\*").plain).toBe("**hi**");
    expect(parseRichText("\\*\\*hi\\*\\*").used).toBe(0);
    const r = parseRichText("**a \\* b**");
    expect(r.plain).toBe("a * b");
    expect(r.used).toBe(FORMAT_BOLD);
    expect(parseRichText("\\\\*x*").plain).toBe("\\x");
    expect(parseRichText("\\\\*x*").used).toBe(FORMAT_ITALIC);
  });

  it("leaves other backslashes alone", () => {
    expect(parseRichText("C:\\temp\\new").plain).toBe("C:\\temp\\new");
  });
});

describe("second review fixes", () => {
  it("closes a format ending in a URL followed by punctuation", () => {
    const r = parseRichText("**go https://example.com**.");
    expect(r.used).toBe(FORMAT_BOLD);
    expect(r.plain).toBe("go https://example.com.");
  });

  it("keeps literal stars at the end of a URL", () => {
    const text = "https://example.com/*_*";
    const r = parseRichText(text);
    expect(r.plain).toBe(text);
    expect(r.used).toBe(0);
  });

  it("ignores markers in a markdown link destination", () => {
    const text = "*open [link](https://example.com/*)";
    const r = parseRichText(text);
    expect(r.used).toBe(0);
    expect(r.plain).toBe("*open link");
  });

  const visible = (t: string) => parseRichText(t).plain;

  it("never leaks markers when a selection spans separate runs", () => {
    const text = "**one** and **two**";
    // Mixed selection: everything becomes bold.
    const on = toggleFormat(text, 0, text.length, FORMAT_BOLD);
    expect(on.text).toBe("**one and two**");
    // Selection starting/ending inside different runs.
    const inner = toggleFormat(text, 2, text.length - 2, FORMAT_BOLD);
    expect(visible(inner.text)).toBe("one and two");
    // Selection of only the bold words, via two selections, unwraps cleanly.
    const off = toggleFormat("**one and two**", 0, 15, FORMAT_BOLD);
    expect(off.text).toBe("one and two");
  });

  it("splits an existing run instead of nesting markers", () => {
    const r = toggleFormat("**hello world**", 8, 13, FORMAT_BOLD);
    expect(r.text).toBe("**hello** world");
  });

  it("merges with an adjacent run of the same format", () => {
    const r = toggleFormat("*a*b", 3, 4, FORMAT_ITALIC);
    expect(r.text).toBe("*ab*");
    const p = parseRichText(r.text);
    expect(p.plain).toBe("ab");
    expect(Array.from(p.flags)).toEqual([FORMAT_ITALIC, FORMAT_ITALIC]);
  });

  it("formats part of a differently formatted run", () => {
    const r = toggleFormat("**hello world**", 8, 13, FORMAT_ITALIC);
    const p = parseRichText(r.text);
    expect(p.plain).toBe("hello world");
    expect(p.flags[7]).toBe(FORMAT_BOLD | FORMAT_ITALIC);
    expect(p.flags[2]).toBe(FORMAT_BOLD);
  });

  it("returns the new selection over the same visible text", () => {
    const r = toggleFormat("**hello world**", 8, 13, FORMAT_BOLD);
    expect(r.text.slice(r.start, r.end)).toBe("world");
  });
});

describe("third review fixes", () => {
  it("formats a bare URL inside a markdown link label", () => {
    const r = parseRichText("[**go https://example.com**](https://target.com)");
    expect(r.plain).toBe("go https://example.com");
    expect(r.used).toBe(FORMAT_BOLD);
    expect(r.links[0].href).toBe("https://target.com");
  });

  it("does not insert a pair that fuses with adjacent markers", () => {
    const r = toggleFormat("*hello*", 7, 7, FORMAT_ITALIC);
    expect(r.text).toBe("*hello*");
    // After a bold run the pair is fine: `**hello**` + `*x*` still parses.
    const bold = toggleFormat("**hello**", 9, 9, FORMAT_ITALIC);
    expect(bold.text).toBe("**hello****");
    expect(bold.start).toBe(10);
  });

  it("still inserts a pair at a clean caret position", () => {
    expect(toggleFormat("ab ", 3, 3, FORMAT_BOLD).text).toBe("ab ****");
    expect(toggleFormat("a b", 2, 2, FORMAT_ITALIC).text).toBe("a **b");
  });
});

describe("caret inside a formatted run", () => {
  it("removes the format from the whole run", () => {
    const r = toggleFormat("say *hello* now", 7, 7, FORMAT_ITALIC);
    expect(r.text).toBe("say hello now");
    expect([r.start, r.end]).toEqual([6, 6]);
  });

  it("works at the edges of the run and for two-character markers", () => {
    expect(toggleFormat("*hello*", 1, 1, FORMAT_ITALIC).text).toBe("hello");
    expect(toggleFormat("*hello*", 6, 6, FORMAT_ITALIC).text).toBe("hello");
    expect(toggleFormat("a **bold** b", 6, 6, FORMAT_BOLD).text).toBe(
      "a bold b"
    );
  });

  it("only removes the format that was toggled", () => {
    const r = toggleFormat("***hello***", 5, 5, FORMAT_ITALIC);
    expect(r.text).toBe("**hello**");
    const p = parseRichText(r.text);
    expect(p.used).toBe(FORMAT_BOLD);
  });

  it("does not treat a caret after the run as inside it", () => {
    expect(toggleFormat("*hello* x", 7, 7, FORMAT_ITALIC).text).toBe(
      "*hello* x"
    );
  });
});
