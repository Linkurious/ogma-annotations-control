import { beforeAll, afterAll, beforeEach, expect, describe, it } from "vitest";
import { BrowserSession, captureScreenshotOnTestEnd } from "./utils";

// A text annotation whose box shows less than all of its text gets a
// clickable eye icon in its corner that opens the full text, and has the
// full text as a native tooltip.
describe("Shortened text preview", () => {
  const session = new BrowserSession();
  const LONG =
    "This note is far too long for its small box, so the end of it is cut " +
    "short. See [the docs](https://example.com/docs) for more.";

  beforeAll(async () => {
    await session.start();
  });

  afterAll(async () => {
    await session.close();
  });

  beforeEach(async () => {
    captureScreenshotOnTestEnd(session, "textPreview");
    await session.refresh();
    await session.page.evaluate(async () => {
      createOgma({});
      createEditor();
      await ogma.view.setZoom(1);
      await ogma.view.setCenter({ x: 0, y: 0 });
    });
  });

  function addTexts() {
    return session.page.evaluate((long) => {
      const cut = createText(-150, -40, 140, 50, long);
      cut.id = "cut";
      const fits = createText(40, -40, 140, 50, "Short");
      fits.id = "fits";
      editor.add(cut);
      editor.add(fits);
    }, LONG);
  }

  const card = ".ogma-annotation-text-preview";
  const marker = '[data-annotation="cut"] .ogma-annotation-text-more';

  it("marks only the text that is cut short, with the full text as its tooltip", async () => {
    await addTexts();
    const result = await session.page.evaluate(() => {
      const group = (id: string) =>
        document.querySelector(`g[data-annotation="${id}"]`)!;
      const title = (id: string) =>
        group(id).querySelector(":scope > title")?.textContent ?? null;
      return {
        cutMarker: !!group("cut").querySelector(".ogma-annotation-text-more"),
        fitsMarker: !!group("fits").querySelector(".ogma-annotation-text-more"),
        cutTitle: title("cut"),
        fitsTitle: title("fits")
      };
    });
    expect(result.cutMarker).toBe(true);
    expect(result.fitsMarker).toBe(false);
    // Markdown links as their label.
    expect(result.cutTitle).toBe(
      LONG.replace("[the docs](https://example.com/docs)", "the docs")
    );
    expect(result.fitsTitle).toBeNull();
  });

  it("opens the full text on a click of the marker, without selecting the annotation", async () => {
    await addTexts();
    await session.page.click(marker);

    const opened = await session.page.evaluate((card) => {
      const el = document.querySelector(card);
      const link = el?.querySelector("a");
      return {
        text: el?.textContent ?? null,
        href: link?.getAttribute("href") ?? null,
        selected: editor.getSelectedAnnotations().features.length
      };
    }, card);
    expect(opened.text).toBe(
      LONG.replace("[the docs](https://example.com/docs)", "the docs")
    );
    expect(opened.href).toBe("https://example.com/docs");
    expect(opened.selected).toBe(0);

    // Clicking it again closes it.
    await session.page.click(marker);
    expect(await session.page.$(card)).toBeNull();
  });

  it("shows the full text in the note's own font and colors", async () => {
    await session.page.evaluate((long) => {
      const text = createText(-150, -40, 140, 50, long, {
        font: "serif",
        fontSize: 16,
        color: "#aa0000",
        background: "#ffeecc"
      } as any);
      text.id = "cut";
      editor.add(text);
    }, LONG);
    await session.page.click(marker);

    const style = await session.page.evaluate((card) => {
      const s = getComputedStyle(document.querySelector(card)!);
      return {
        font: s.fontFamily,
        size: s.fontSize,
        color: s.color,
        background: s.backgroundColor
      };
    }, card);
    expect(style).toEqual({
      font: "serif",
      size: "16px",
      color: "rgb(170, 0, 0)",
      background: "rgb(255, 238, 204)"
    });
  });

  it("puts the marker in the box's bottom-right corner, and makes the card as wide as the box", async () => {
    await session.page.evaluate((long) => {
      const text = createText(-150, -40, 260, 50, long + " " + long, {
        padding: 6
      } as any);
      text.id = "cut";
      editor.add(text);
    }, LONG);
    const corner = await session.page.evaluate((marker) => {
      const box = document
        .querySelector('[data-annotation="cut"] rect')!
        .getBoundingClientRect();
      const icon = document.querySelector(marker)!.getBoundingClientRect();
      return {
        right: Math.round(box.right - icon.right),
        bottom: Math.round(box.bottom - icon.bottom)
      };
    }, marker);
    expect(corner).toEqual({ right: 6, bottom: 6 });

    await session.page.click(marker);
    const widths = await session.page.evaluate((card) => {
      const box = document
        .querySelector('[data-annotation="cut"] rect')!
        .getBoundingClientRect();
      return {
        box: Math.round(box.width),
        card: Math.round(
          document.querySelector(card)!.getBoundingClientRect().width
        )
      };
    }, card);
    expect(widths.card).toBe(widths.box);
  });

  it("scales the card with the note as the view zooms", async () => {
    await addTexts();
    await session.page.click(marker);
    const measure = () =>
      session.page.evaluate((card) => {
        const el = document.querySelector(card)!.getBoundingClientRect();
        const box = document
          .querySelector('[data-annotation="cut"] rect')!
          .getBoundingClientRect();
        return {
          box: Math.round(box.width),
          card: Math.round(el.width),
          height: Math.round(el.height)
        };
      }, card);
    const atOne = await measure();
    expect(atOne.card).toBe(140);
    await session.page.evaluate(() => ogma.view.setZoom(2));
    const atTwo = await measure();
    expect(atTwo.card).toBe(atTwo.box);
    expect(atTwo.card).toBe(280);
    // The text too, not just the width: the same lines, twice as tall.
    expect(atTwo.height).toBe(atOne.height * 2);
  });

  it("closes the eye while the card is open", async () => {
    await addTexts();
    const state = () =>
      session.page.evaluate(
        (marker) =>
          document.querySelector(marker)!.getAttribute("aria-expanded"),
        marker
      );
    expect(await state()).toBe("false");
    await session.page.click(marker);
    expect(await state()).toBe("true");
    await session.page.click(marker);
    expect(await session.page.$(card)).toBeNull();
    expect(await state()).toBe("false");
  });

  it("closes on a click elsewhere and on Escape, but not on a click inside", async () => {
    await addTexts();
    await session.page.click(marker);
    await session.page.click(card);
    expect(await session.page.$(card)).not.toBeNull();

    const empty = await session.page.evaluate(() =>
      screenToPage({ x: 0, y: 150 })
    );
    await session.page.mouse.click(empty.x, empty.y);
    expect(await session.page.$(card)).toBeNull();

    await session.page.click(marker);
    expect(await session.page.$(card)).not.toBeNull();
    await session.page.keyboard.press("Escape");
    expect(await session.page.$(card)).toBeNull();
  });

  it("closes when the annotation changes", async () => {
    await addTexts();
    await session.page.click(marker);
    await session.page.evaluate(() =>
      editor.updateStyle("cut", { color: "#f00" } as any)
    );
    expect(await session.page.$(card)).toBeNull();
  });

  it("keeps a plain ellipsis in exports", async () => {
    await addTexts();
    const svg = await session.page.evaluate(() =>
      ogma.export.svg({ clip: true, download: false })
    );
    expect(svg).not.toContain("ogma-annotation-text-more");
    expect(svg).toContain("…");
  });
});
