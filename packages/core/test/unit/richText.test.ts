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

const visible = (t: string) => parseRichText(t).plain;

describe("parseRichText", () => {
  describe("markers", () => {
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

    it("formats across lines, including markers at line breaks", () => {
      for (const text of ["**a\nb**", "**a\nb\n**", "**\na\nb**"]) {
        const r = parseRichText(text);
        expect(r.plain.replace(/\n/g, "")).toBe("ab");
        expect(r.used).toBe(FORMAT_BOLD);
        expect(r.flags[r.plain.indexOf("a")]).toBe(FORMAT_BOLD);
        expect(r.flags[r.plain.indexOf("b")]).toBe(FORMAT_BOLD);
      }
    });

    it("splits text into runs of identical formatting", () => {
      const r = parseRichText("ab **cd** ef");
      const runs = splitRuns(r.plain, r.flags, 0, r.plain.length);
      expect(runs.map((x) => x.text)).toEqual(["ab ", "cd", " ef"]);
      expect(runs[1].flags).toBe(FORMAT_BOLD);
    });

    it("parses many unmatched openers in linear-ish time", () => {
      const t0 = performance.now();
      const r = parseRichText("__x ".repeat(20000));
      expect(r.used).toBe(0);
      expect(performance.now() - t0).toBeLessThan(500);
    });
  });

  describe("escapes", () => {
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

  describe("URLs", () => {
    it("ignores markers inside URLs", () => {
      const text = "see https://x.com/a__b__c ok";
      expect(parseRichText(text).plain).toBe(text);
    });

    it("keeps literal stars at the end of a URL", () => {
      const text = "https://example.com/*_*";
      const r = parseRichText(text);
      expect(r.plain).toBe(text);
      expect(r.used).toBe(0);
    });

    it("closes a format that ends with a URL", () => {
      const r = parseRichText("**visit https://example.com**");
      expect(r.plain).toBe("visit https://example.com");
      expect(r.used).toBe(FORMAT_BOLD);
    });

    it("closes a format ending in a URL followed by punctuation", () => {
      const r = parseRichText("**go https://example.com**.");
      expect(r.used).toBe(FORMAT_BOLD);
      expect(r.plain).toBe("go https://example.com.");
    });
  });

  describe("markdown links", () => {
    it("keeps links on formatted labels", () => {
      const r = parseRichText("see [**my docs**](https://example.com) now");
      expect(r.plain).toBe("see my\u00a0docs now");
      expect(r.links).toEqual([
        { start: 4, end: 11, href: "https://example.com" }
      ]);
      expect(r.flags[4]).toBe(FORMAT_BOLD);
      expect(r.flags[0]).toBe(0);
    });

    it("formats a bare URL inside a label", () => {
      const r = parseRichText(
        "[**go https://example.com**](https://target.com)"
      );
      expect(r.plain).toBe("go\u00a0https://example.com");
      expect(r.used).toBe(FORMAT_BOLD);
      expect(r.links[0].href).toBe("https://target.com");
    });

    it("ignores markers in the link destination", () => {
      const text = "*open [link](https://example.com/*)";
      const r = parseRichText(text);
      expect(r.used).toBe(0);
      expect(r.plain).toBe("*open link");
    });
  });
});

describe("toggleFormat", () => {
  describe("with a selection", () => {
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

    it("keeps edge spaces outside the markers", () => {
      const r = toggleFormat("say hello now", 3, 10, FORMAT_BOLD);
      expect(r.text).toBe("say **hello** now");
      expect(visible(r.text)).toBe("say hello now");
      expect(toggleFormat("a   b", 1, 4, FORMAT_BOLD).text).toBe("a   b");
    });

    it("adds italic to bold text without losing the bold", () => {
      expect(toggleFormat("**hello**", 2, 7, FORMAT_ITALIC).text).toBe(
        "***hello***"
      );
      expect(toggleFormat("**hello**", 0, 9, FORMAT_ITALIC).text).toBe(
        "***hello***"
      );
    });

    it("removes only the toggled format from combined formats", () => {
      expect(toggleFormat("***hello***", 3, 8, FORMAT_ITALIC).text).toBe(
        "**hello**"
      );
      expect(toggleFormat("***hello***", 3, 8, FORMAT_BOLD).text).toBe(
        "*hello*"
      );
    });

    it("never leaks markers when a selection spans separate runs", () => {
      const text = "**one** and **two**";
      // Mixed selection: everything becomes bold.
      const on = toggleFormat(text, 0, text.length, FORMAT_BOLD);
      expect(on.text).toBe("**one and two**");
      // Selection starting/ending inside different runs.
      const inner = toggleFormat(text, 2, text.length - 2, FORMAT_BOLD);
      expect(visible(inner.text)).toBe("one and two");
      // A fully bold selection unwraps cleanly.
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

  describe("with an empty selection", () => {
    it("puts the caret between inserted markers", () => {
      const r = toggleFormat("ab", 1, 1, FORMAT_ITALIC);
      expect(r.text).toBe("a**b");
      expect(r.start).toBe(2);
      expect(toggleFormat("ab ", 3, 3, FORMAT_BOLD).text).toBe("ab ****");
      expect(toggleFormat("a b", 2, 2, FORMAT_ITALIC).text).toBe("a **b");
    });

    it("does not insert a pair that fuses with adjacent markers", () => {
      expect(toggleFormat("*hello*", 7, 7, FORMAT_ITALIC).text).toBe("*hello*");
      // After a bold run the pair is fine: `**hello**` + `*x*` still parses.
      const bold = toggleFormat("**hello**", 9, 9, FORMAT_ITALIC);
      expect(bold.text).toBe("**hello****");
      expect(bold.start).toBe(10);
    });

    it("removes the format from the whole run the caret is in", () => {
      const r = toggleFormat("say *hello* now", 7, 7, FORMAT_ITALIC);
      expect(r.text).toBe("say hello now");
      expect([r.start, r.end]).toEqual([6, 6]);
    });

    it("treats the edges of a run as inside it", () => {
      expect(toggleFormat("*hello*", 1, 1, FORMAT_ITALIC).text).toBe("hello");
      expect(toggleFormat("*hello*", 6, 6, FORMAT_ITALIC).text).toBe("hello");
      expect(toggleFormat("a **bold** b", 6, 6, FORMAT_BOLD).text).toBe(
        "a bold b"
      );
    });

    it("removes only the toggled format from the run", () => {
      const r = toggleFormat("***hello***", 5, 5, FORMAT_ITALIC);
      expect(r.text).toBe("**hello**");
      expect(parseRichText(r.text).used).toBe(FORMAT_BOLD);
    });

    it("does not treat a caret after the run as inside it", () => {
      expect(toggleFormat("*hello* x", 7, 7, FORMAT_ITALIC).text).toBe(
        "*hello* x"
      );
    });
  });
});

describe("parseRichText cache", () => {
  it("returns the same result for the same text, never for detail parses", () => {
    expect(parseRichText("**a**")).toBe(parseRichText("**a**"));
    expect(parseRichText("**a**", true)).not.toBe(parseRichText("**a**", true));
    expect(parseRichText("**a**", true).tokens).toHaveLength(2);
  });

  it("stays correct when more distinct texts than the cache holds are parsed", () => {
    for (let i = 0; i < 100; i++) {
      expect(parseRichText(`*t${i}*`).plain).toBe(`t${i}`);
    }
    expect(parseRichText("*t0*").plain).toBe("t0");
  });
});

describe("underscores inside words", () => {
  it("keeps snake__case__names literal", () => {
    const parsed = parseRichText("snake__case__name");
    expect(parsed.plain).toBe("snake__case__name");
    expect(parsed.used).toBe(0);
  });

  it("still underlines at word boundaries and next to punctuation", () => {
    expect(parseRichText("a __b__ c").used).toBe(4);
    expect(parseRichText("(__b__).").plain).toBe("(b).");
  });

  it("does not restrict * inside words", () => {
    expect(parseRichText("a*b*c").plain).toBe("abc");
  });
});

describe("toggleFormat at an empty marker pair", () => {
  it("does not break an empty bold pair when toggling italic inside it", () => {
    const result = toggleFormat("****", 2, 2, FORMAT_ITALIC);
    expect(result.text).not.toBe("**");
  });

  it("still removes a lone empty italic pair", () => {
    expect(toggleFormat("a**b", 2, 2, FORMAT_ITALIC).text).toBe("ab");
  });
});
