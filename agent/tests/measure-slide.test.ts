// @vitest-environment happy-dom
import { createParser, type ElementNode } from "@ingenui/incremental-jsx-parser/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { SlideLayoutIssue } from "../src/protocol";
import { extractDeckFromAst } from "../src/slides/adapter";
import { createDeckMeasurer } from "../src/slides/measure-slide";

/**
 * happy-dom computes styles but lays nothing out, so geometry is scripted here: every element sits
 * well inside the slide unless its text says otherwise. The stage is drawn at half size (as the
 * deck's --suraido-scale would), so measured overflow must be scaled back to canvas pixels.
 */
const STAGE = { left: 0, top: 0, width: 960, height: 540 };
function rectFor(el: Element): DOMRect {
  // Only an element's own text places it, so its ancestors stay inside the slide
  const text = [...el.childNodes]
    .filter((n) => n.nodeType === Node.TEXT_NODE)
    .map((n) => n.textContent)
    .join("");
  if (el.classList.contains("stage"))
    return new DOMRect(STAGE.left, STAGE.top, STAGE.width, STAGE.height);
  if (text.includes("SPILL-BOTTOM")) return new DOMRect(10, 500, 100, 60); // bottom 560 → 20px over → 40 canvas px
  if (text.includes("SPILL-RIGHT")) return new DOMRect(900, 10, 90, 20); // right 990 → 30 over → 60 canvas px
  if (text.includes("EDGE-RIGHT")) return new DOMRect(900, 10, 61, 20); // right 961 → 2 canvas px: tolerated
  if (text.includes("EDGE")) return new DOMRect(10, 500, 100, 41); // bottom 541 → 1px over → 2 canvas px: tolerated
  if (text.includes("NO-BOX")) return new DOMRect(0, 900, 0, 0);
  if (text.includes("ZERO-WIDTH")) return new DOMRect(10, 600, 0, 40);
  if (text.includes("ZERO-HEIGHT")) return new DOMRect(10, 600, 100, 0);
  return new DOMRect(10, 10, 100, 20);
}

// happy-dom leaves these computed values empty; a browser reports its initial values.
/** Where elements are; a test may swap in its own layout (reset after each test). */
let placeRect: (el: Element) => DOMRect = rectFor;

const CSS = `
  * { opacity: 1; visibility: visible; background-image: none; background-color: rgba(0, 0, 0, 0); }
  .stage { font-size: 32px; color: rgb(22, 24, 29); background-color: rgb(251, 250, 248); }
  .suraido-aside { font-size: 23px; }
  .tiny-aside .suraido-aside { font-size: 12px; }
  .genui-callout.is-muted { color: rgb(190, 190, 190); }
  .genui-callout.is-accent { color: rgb(255, 255, 255); background-color: rgb(47, 109, 246); }
  h1, h2 { font-size: 92px; }
`;

function slidesOf(jsx: string): readonly ElementNode[] {
  const parser = createParser({ mismatchedTag: "autoclose" });
  parser.write(jsx);
  parser.end();
  return extractDeckFromAst(parser.getTree()).slides;
}

describe("createDeckMeasurer (layout logic under scripted geometry)", () => {
  let style: HTMLStyleElement;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame"] });
    style = document.createElement("style");
    style.textContent = CSS;
    document.head.appendChild(style);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      return placeRect(this);
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("stage") ? 1920 : 0;
    });
  });
  afterEach(() => {
    placeRect = rectFor;
    style.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  function measure(slides: readonly ElementNode[]) {
    const reports: SlideLayoutIssue[][] = [];
    const measurer = createDeckMeasurer((issues) => reports.push(issues));
    measurer.update(slides);
    const settle = () => {
      vi.advanceTimersByTime(250);
      vi.advanceTimersToNextFrame();
    };
    settle();
    return { reports, measurer, settle };
  }

  const kinds = (issues: SlideLayoutIssue[] | undefined) =>
    (issues ?? []).map((i) => `${i.slideIndex}:${i.kind}`);

  it("reports nothing for a slide that fits, and draws one hidden stage per slide", () => {
    const { reports } = measure(
      slidesOf(
        "<Deck><Slide><Heading>Fine</Heading><Paragraph>Body</Paragraph></Slide><Slide><Paragraph>Two</Paragraph></Slide></Deck>",
      ),
    );
    expect(reports).toEqual([[]]);
    const host = document.querySelector(".genui-measure")!;
    expect(host.getAttribute("aria-hidden")).toBe("true");
    expect(host.querySelectorAll(":scope > .stage")).toHaveLength(2);
    expect((host.querySelector(".stage") as HTMLElement).style.width).toBe("1920px");
    expect((host.querySelector(".stage") as HTMLElement).style.height).toBe("1080px");
  });

  it("reports content past the bottom and right edges in canvas pixels, on any slide", () => {
    const { reports } = measure(
      slidesOf(
        "<Deck><Slide><Paragraph>ok</Paragraph></Slide>" +
          "<Slide><Paragraph>SPILL-BOTTOM</Paragraph><Paragraph>SPILL-RIGHT</Paragraph><Paragraph>EDGE</Paragraph><Paragraph>NO-BOX</Paragraph></Slide></Deck>",
      ),
    );
    expect(reports.at(-1)).toEqual([
      {
        slideIndex: 1,
        kind: "clip_bottom",
        message: '<p> ("SPILL-BOTTOM") clips past bottom edge by 40px',
      },
      {
        slideIndex: 1,
        kind: "clip_right",
        message: '<p> ("SPILL-RIGHT") clips past right edge by 60px',
      },
    ]);
  });

  it("reports a stage whose content scrolls past its own box", () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("stage") ? 1200 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("stage") ? 1080 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("stage") ? 1922 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("stage") ? 1920 : 0;
    });
    const { reports } = measure(slidesOf("<Deck><Slide><Paragraph>ok</Paragraph></Slide></Deck>"));
    // 2px of horizontal slack is tolerated; 120px down is not
    expect(reports.at(-1)).toEqual([
      {
        slideIndex: 0,
        kind: "clip_bottom",
        message: "Slide content overflows bottom by 120px (1920x1080 canvas)",
      },
    ]);
  });

  it("holds body text to 30px but suraido's small print to a lower floor", () => {
    const { reports } = measure(
      slidesOf(
        "<Deck><Slide><Paragraph>body</Paragraph><Aside>by design</Aside></Slide>" +
          '<Slide layout="pad"><Callout tone="accent">default size</Callout></Slide></Deck>',
      ),
    );
    // 32px body, a 23px Aside and a Callout inheriting the slide's text size all pass
    expect(reports.at(-1)).toEqual([]);
    style.textContent = `${CSS} .stage { font-size: 16px; }`;
    const again = measure(slidesOf("<Deck><Slide><Paragraph>body</Paragraph></Slide></Deck>"));
    expect(again.reports.at(-1)).toEqual([
      { slideIndex: 0, kind: "small_text", message: '<p> ("body") font-size 16px < 30px' },
    ]);
  });

  it("still flags small print that is smaller than the theme's own small sizes", () => {
    style.textContent = `${CSS} .suraido-aside { font-size: 12px; }`;
    const { reports } = measure(slidesOf("<Deck><Slide><Aside>tiny</Aside></Slide></Deck>"));
    expect(reports.at(-1)).toEqual([
      { slideIndex: 0, kind: "small_text", message: '<p> ("tiny") font-size 12px < 18px' },
    ]);
  });

  it("checks contrast against the composited background, with the large-text allowance", () => {
    const { reports } = measure(
      slidesOf(
        '<Deck><Slide><Callout tone="muted">pale</Callout><Callout tone="accent">on blue</Callout></Slide></Deck>',
      ),
    );
    const [issue, ...rest] = reports.at(-1)!;
    expect(rest).toEqual([]);
    expect(issue).toMatchObject({ slideIndex: 0, kind: "low_contrast" });
    expect(issue!.message).toMatch(/^<div> \("pale"\) contrast 1\.\d\d:1 < 4\.5:1$/);

    // 92px headings only need 3:1; this grey on near-white is ~2.6:1, so it is still too faint
    style.textContent = `${CSS} h1, h2 { color: rgb(150, 150, 150); }`;
    const heading = measure(slidesOf("<Deck><Slide><Heading>Big</Heading></Slide></Deck>"));
    expect(heading.reports.at(-1)?.[0]?.message).toMatch(/< 3:1$/);
    style.textContent = `${CSS} h1, h2 { color: rgb(130, 130, 130); }`;
    const passing = measure(slidesOf("<Deck><Slide><Heading>Big</Heading></Slide></Deck>"));
    expect(passing.reports.at(-1)).toEqual([]);
  });

  it("composites translucent layers and skips text over gradients", () => {
    // Black text on 40% black over white reads as black on rgb(153,153,153): ~7.4:1, fine;
    // at 85% black the background is rgb(38,38,38): ~1.4:1, flagged.
    style.textContent = `${CSS} .genui-callout.is-muted { color: rgb(0, 0, 0); background-color: rgba(0, 0, 0, 0.4); }`;
    expect(
      measure(slidesOf('<Deck><Slide><Callout tone="muted">x</Callout></Slide></Deck>')).reports.at(
        -1,
      ),
    ).toEqual([]);
    style.textContent = `${CSS} .genui-callout.is-muted { color: rgb(0, 0, 0); background-color: rgba(0, 0, 0, 0.85); }`;
    expect(
      kinds(
        measure(
          slidesOf('<Deck><Slide><Callout tone="muted">x</Callout></Slide></Deck>'),
        ).reports.at(-1),
      ),
    ).toEqual(["0:low_contrast"]);
    style.textContent = `${CSS} .genui-callout.is-muted { color: rgb(250, 250, 250); background-image: linear-gradient(red, blue); }`;
    expect(
      measure(slidesOf('<Deck><Slide><Callout tone="muted">x</Callout></Slide></Deck>')).reports.at(
        -1,
      ),
    ).toEqual([]);
  });

  it("ignores hidden elements and reports images that failed to load", () => {
    vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(0);
    style.textContent = `${CSS} .genui-callout { display: none; font-size: 4px; }`;
    const { reports } = measure(
      slidesOf(
        '<Deck><Slide><Image src="https://example.com/a.png" alt="a" /><Callout tone="muted">hidden SPILL-BOTTOM</Callout></Slide></Deck>',
      ),
    );
    expect(reports.at(-1)).toEqual([
      {
        slideIndex: 0,
        kind: "broken_image",
        message: "Image failed to load: https://example.com/a.png",
      },
    ]);
  });

  it("caps issues per slide and overall", () => {
    const spill = Array.from(
      { length: 6 },
      (_, i) => `<Paragraph>SPILL-BOTTOM ${i}</Paragraph>`,
    ).join("");
    const deck = `<Deck>${Array.from({ length: 5 }, () => `<Slide>${spill}</Slide>`).join("")}</Deck>`;
    const report = measure(slidesOf(deck)).reports.at(-1)!;
    expect(report).toHaveLength(12);
    expect(kinds(report)).toEqual(
      [0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2].map((i) => `${i}:clip_bottom`),
    );
  });

  it("redraws only slides that changed, drops removed ones, and reports only when the result changes", () => {
    const first = slidesOf(
      "<Deck><Slide><Paragraph>one</Paragraph></Slide><Slide><Paragraph>two</Paragraph></Slide></Deck>",
    );
    const { reports, measurer, settle } = measure(first);
    const stages = () => [...document.querySelectorAll<HTMLElement>(".genui-measure > .stage")];
    const [stage0, stage1] = stages();
    const drawn0 = stage0!.firstElementChild;

    // Same array: nothing scheduled
    measurer.update(first);
    settle();
    expect(reports).toHaveLength(1);

    // Slide 2 changes: slide 1 keeps its drawing, slide 2 is redrawn and now spills
    const changed = slidesOf(
      "<Deck><Slide><Paragraph>one</Paragraph></Slide><Slide><Paragraph>SPILL-RIGHT</Paragraph></Slide></Deck>",
    );
    measurer.update([first[0]!, changed[1]!]);
    settle();
    // Redrawing an unchanged slide would re-create (and re-fetch) its images, so reuse is the point
    expect(stages()[0]!.firstElementChild).toBe(drawn0);
    expect(stages()[1]).toBe(stage1);
    expect(kinds(reports.at(-1))).toEqual(["1:clip_right"]);

    // A new deck with the same (empty) result is not reported again
    measurer.update([first[0]!]);
    settle();
    expect(stages()).toHaveLength(1);
    expect(reports.map((r) => r.length)).toEqual([0, 1, 0]);
    measurer.update(slidesOf("<Deck><Slide><Paragraph>other</Paragraph></Slide></Deck>"));
    settle();
    expect(reports).toHaveLength(3);
  });

  it("debounces while streaming and re-measures a slide when one of its images settles", () => {
    const complete = vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(false);
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(0);
    const reports: SlideLayoutIssue[][] = [];
    const measurer = createDeckMeasurer((issues) => reports.push(issues));
    const deck = slidesOf(
      '<Deck><Slide><Image src="https://example.com/a.png" alt="a" /></Slide></Deck>',
    );
    measurer.update(deck);
    vi.advanceTimersByTime(200);
    measurer.update(
      slidesOf('<Deck><Slide><Image src="https://example.com/a.png" alt="a" /></Slide></Deck>'),
    );
    vi.advanceTimersByTime(200);
    vi.advanceTimersToNextFrame();
    expect(reports).toEqual([]); // the second update restarted the 250ms wait
    vi.advanceTimersByTime(50);
    vi.advanceTimersToNextFrame();
    expect(reports).toEqual([[]]);

    // The image fails after the first measurement: only an image event can reveal that
    complete.mockReturnValue(true);
    document.querySelector(".genui-measure img")!.dispatchEvent(new Event("error"));
    vi.advanceTimersByTime(250);
    vi.advanceTimersToNextFrame();
    expect(kinds(reports.at(-1))).toEqual(["0:broken_image"]);

    measurer.destroy();
    expect(document.querySelector(".genui-measure")).toBeNull();
    measurer.update(slidesOf("<Deck><Slide><Paragraph>late</Paragraph></Slide></Deck>"));
  });

  it("cancels a pending measurement on destroy", () => {
    const onIssues = vi.fn();
    const measurer = createDeckMeasurer(onIssues);
    measurer.update(slidesOf("<Deck><Slide><Paragraph>x</Paragraph></Slide></Deck>"));
    measurer.destroy();
    vi.advanceTimersByTime(1000);
    vi.advanceTimersToNextFrame();
    expect(onIssues).not.toHaveBeenCalled();
  });

  it("ignores boxes with no area and edges within 2 canvas pixels", () => {
    const { reports } = measure(
      slidesOf(
        "<Deck><Slide><Paragraph>EDGE</Paragraph><Paragraph>EDGE-RIGHT</Paragraph><Paragraph>NO-BOX</Paragraph>" +
          "<Paragraph>ZERO-WIDTH</Paragraph><Paragraph>ZERO-HEIGHT</Paragraph></Slide></Deck>",
      ),
    );
    expect(reports.at(-1)).toEqual([]);
  });

  it("names a clipping element without text by its tag, and quotes at most 28 trimmed characters", () => {
    placeRect = (el) => (el.tagName === "UL" ? new DOMRect(10, 500, 100, 60) : rectFor(el));
    const { reports } = measure(
      slidesOf(
        "<Deck><Slide><List><Item>a</Item></List><Paragraph>SPILL-BOTTOM and then a much longer sentence</Paragraph></Slide></Deck>",
      ),
    );
    expect(reports.at(-1)?.map((i) => i.message)).toEqual([
      "<ul> clips past bottom edge by 40px",
      '<p> ("SPILL-BOTTOM and then a much") clips past bottom edge by 40px',
    ]);
  });

  it("only checks the type of elements that hold text themselves", () => {
    style.textContent = `${CSS} ul { font-size: 10px; } li { font-size: 32px; }`;
    const { reports } = measure(
      slidesOf("<Deck><Slide><List> <Item>a</Item> </List></Slide></Deck>"),
    );
    expect(reports.at(-1)).toEqual([]);
  });

  it("reports the same problem once and caps a slide at four even within one element", () => {
    style.textContent = `${CSS} p { font-size: 12px; }`;
    const { reports } = measure(
      slidesOf(
        "<Deck><Slide><Paragraph>SPILL-BOTTOM</Paragraph><Paragraph>SPILL-BOTTOM</Paragraph></Slide></Deck>",
      ),
    );
    // Both paragraphs produce the same two messages: each kept once
    expect(kinds(reports.at(-1))).toEqual(["0:clip_bottom", "0:small_text"]);

    const busy = measure(
      slidesOf(
        "<Deck><Slide><Paragraph>SPILL-BOTTOM a</Paragraph><Paragraph>SPILL-BOTTOM b</Paragraph><Paragraph>SPILL-BOTTOM c</Paragraph></Slide></Deck>",
      ),
    );
    // Three paragraphs × (clip + small) = 6 candidates, cut at 4 mid-element
    expect(busy.reports.at(-1)).toHaveLength(4);
  });

  it("reports horizontal overflow of the stage and tolerates exactly 2px either way", () => {
    const box = (scroll: { h: number; w: number }) => {
      vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (
        this: HTMLElement,
      ) {
        return this.classList.contains("stage") ? scroll.h : 0;
      });
      vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (
        this: HTMLElement,
      ) {
        return this.classList.contains("stage") ? 1080 : 0;
      });
      vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (
        this: HTMLElement,
      ) {
        return this.classList.contains("stage") ? scroll.w : 0;
      });
      vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
        this: HTMLElement,
      ) {
        return this.classList.contains("stage") ? 1920 : 0;
      });
    };
    box({ h: 1082, w: 1950 });
    expect(
      measure(slidesOf("<Deck><Slide><Paragraph>ok</Paragraph></Slide></Deck>")).reports.at(-1),
    ).toEqual([
      {
        slideIndex: 0,
        kind: "clip_right",
        message: "Slide content overflows right by 30px (1920x1080 canvas)",
      },
    ]);
  });

  it("measures nothing on a stage that has no size, and does not scale by an unknown width", () => {
    for (const empty of [new DOMRect(0, 0, 0, 540), new DOMRect(0, 0, 960, 0)]) {
      placeRect = (el) => (el.classList.contains("stage") ? empty : rectFor(el));
      expect(
        measure(
          slidesOf("<Deck><Slide><Paragraph>SPILL-BOTTOM</Paragraph></Slide></Deck>"),
        ).reports.at(-1),
      ).toEqual([]);
    }
    placeRect = rectFor;
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(0);
    expect(
      measure(
        slidesOf("<Deck><Slide><Paragraph>SPILL-BOTTOM</Paragraph></Slide></Deck>"),
      ).reports.at(-1)?.[0]?.message,
    ).toBe('<p> ("SPILL-BOTTOM") clips past bottom edge by 20px');
  });

  it("allows exactly the floor size and 3:1 for text of exactly 48px", () => {
    style.textContent = `${CSS} .stage { font-size: 30px; } h1, h2 { font-size: 48px; color: rgb(130, 130, 130); }`;
    expect(
      measure(
        slidesOf("<Deck><Slide><Heading>Big</Heading><Paragraph>body</Paragraph></Slide></Deck>"),
      ).reports.at(-1),
    ).toEqual([]);
  });

  it("composites translucent text and backgrounds down to the first opaque layer", () => {
    // Text rgba(20,20,20,0.3) on rgb(251,250,248) is ≈ rgb(181.7, 181, 179.6): ≈1.95:1.
    style.textContent = `${CSS} .genui-callout.is-muted { color: rgba(20, 20, 20, 0.3); }`;
    const pale = measure(
      slidesOf('<Deck><Slide><Callout tone="muted">x</Callout></Slide></Deck>'),
    ).reports.at(-1);
    expect(pale?.[0]?.message).toMatch(/contrast 1\.9\d:1 < 4\.5:1/);

    // A 20% white panel on a dark slide is still dark: black text on it is ~2.7:1, not 21:1
    style.textContent = `${CSS} .stage { background-color: rgb(40, 40, 40); } .genui-callout.is-muted { color: rgb(0, 0, 0); background-color: rgba(255, 255, 255, 0.2); }`;
    const dark = measure(
      slidesOf('<Deck><Slide><Callout tone="muted">x</Callout></Slide></Deck>'),
    ).reports.at(-1);
    expect(dark?.[0]?.message).toMatch(/contrast 2\.\d\d:1 < 4\.5:1/);
  });

  it("re-measures when an image finishes loading", () => {
    let loaded = false;
    placeRect = (el) =>
      loaded && el.tagName === "IMG" ? new DOMRect(10, 500, 100, 60) : rectFor(el);
    vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(false);
    const { reports, settle } = measure(
      slidesOf(
        '<Deck><Slide><Image src="https://example.com/tall.png" alt="tall" /></Slide></Deck>',
      ),
    );
    expect(reports).toEqual([[]]);
    loaded = true;
    document.querySelector(".genui-measure img")!.dispatchEvent(new Event("load"));
    settle();
    expect(reports.at(-1)).toEqual([
      { slideIndex: 0, kind: "clip_bottom", message: "<img> clips past bottom edge by 40px" },
    ]);
  });

  it("does not restart the wait when handed the slides it already has", () => {
    const reports: SlideLayoutIssue[][] = [];
    const measurer = createDeckMeasurer((issues) => reports.push(issues));
    const slides = slidesOf("<Deck><Slide><Paragraph>x</Paragraph></Slide></Deck>");
    measurer.update(slides);
    vi.advanceTimersByTime(200);
    measurer.update(slides);
    vi.advanceTimersByTime(50);
    vi.advanceTimersToNextFrame();
    expect(reports).toEqual([[]]);
  });

  it("stops at the first opaque background, whatever lies further up", () => {
    // The page behind the slide has a gradient; the opaque slide covers it, so text is still judged
    style.textContent = `${CSS} body { background-image: linear-gradient(red, blue); } .genui-callout.is-muted { color: rgb(200, 200, 200); }`;
    expect(
      kinds(
        measure(
          slidesOf('<Deck><Slide><Callout tone="muted">x</Callout></Slide></Deck>'),
        ).reports.at(-1),
      ),
    ).toEqual(["0:low_contrast"]);
  });

  it("stops at four issues even when one element raises several at once", () => {
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("stage") ? 1200 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("stage") ? 1080 : 0;
    });
    style.textContent = `${CSS} p { font-size: 12px; }`;
    // stage overflow (1) + first paragraph clip & size (3) + second paragraph's clip (4): its size is cut
    const report = measure(
      slidesOf(
        "<Deck><Slide><Paragraph>SPILL-BOTTOM one</Paragraph><Paragraph>SPILL-BOTTOM two</Paragraph></Slide></Deck>",
      ),
    ).reports.at(-1)!;
    expect(report.map((i) => i.message)).toEqual([
      "Slide content overflows bottom by 120px (1920x1080 canvas)",
      '<p> ("SPILL-BOTTOM one") clips past bottom edge by 40px',
      '<p> ("SPILL-BOTTOM one") font-size 12px < 30px',
      '<p> ("SPILL-BOTTOM two") clips past bottom edge by 40px',
    ]);
  });

  it("quotes the text without the whitespace around it", () => {
    const report = measure(
      slidesOf("<Deck><Slide><Paragraph>   SPILL-BOTTOM padded   </Paragraph></Slide></Deck>"),
    ).reports.at(-1);
    expect(report?.[0]?.message).toBe('<p> ("SPILL-BOTTOM padded") clips past bottom edge by 40px');
  });
});
