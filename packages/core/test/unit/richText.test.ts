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
