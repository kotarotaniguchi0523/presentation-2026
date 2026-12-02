import { describe, expect, it } from "vite-plus/test";
import {
  MAX_SLIDES_PER_TARGET,
  applyDeckEdit,
  applySlideEdit,
  extractModelJsx,
  locateDeck,
  locateSlides,
  parseSlideDeck,
  verifyEditedDeck,
  type LocatedDeck,
} from "../src/slides/deck-edit";

const COVER = '<Slide layout="cover"><Heading level={1}>表紙</Heading></Slide>';
const PROBLEM =
  "<Slide>\n    <Heading>課題</Heading>\n    <List><Item>遅い</Item></List>\n  </Slide>";
const END = '<Slide path="end"><Heading>まとめ</Heading><Paragraph>以上</Paragraph></Slide>';
const DECK = `<Deck title="発表" theme="noel">\n  ${COVER}\n  ${PROBLEM}\n  ${END}\n</Deck>`;

function located(jsx = DECK): LocatedDeck {
  const deck = locateDeck(jsx);
  if (!deck) throw new Error("fixture deck must locate");
  return deck;
}

describe("parseSlideDeck", () => {
  it("reads the slides and reports schema errors", () => {
    const parsed = parseSlideDeck(DECK);
    expect(parsed.slides.map((s) => s.props.path ?? s.props.layout ?? "")).toEqual([
      "cover",
      "",
      "end",
    ]);
    expect(parsed.errors).toEqual([]);
    expect(parsed.tree[0]).toMatchObject({ kind: "element", tag: "Deck" });

    expect(parseSlideDeck("<Slide><div>x</div></Slide>").errors).toEqual([
      expect.stringContaining("div"),
    ]);
    // The same checks serve every call
    expect(parseSlideDeck("<Slide><span /></Slide>").errors).toEqual([
      expect.stringContaining("span"),
    ]);
  });
});

describe("locateSlides", () => {
  it("finds every slide's exact source, whatever the whitespace in its tags", () => {
    const jsx =
      '<Deck><Slide\n  layout="center"><Heading>A</Heading></Slide >\n<Slide>B</Slide\n></Deck>';
    const ranges = locateSlides(jsx)!;
    expect(ranges.map((r) => jsx.slice(r.start, r.end))).toEqual([
      '<Slide\n  layout="center"><Heading>A</Heading></Slide >',
      "<Slide>B</Slide\n>",
    ]);
    expect(locateSlides(DECK)!.map((r) => DECK.slice(r.start, r.end))).toEqual([
      COVER,
      PROBLEM,
      END,
    ]);
    expect(locateSlides("<Deck></Deck>")).toEqual([]);
  });

  it("ignores tags that only start like Slide", () => {
    const jsx = "<Deck><Slide><SlideNote>n</SlideNote></Slide></Deck>";
    expect(locateSlides(jsx)!.map((r) => jsx.slice(r.start, r.end))).toEqual([
      "<Slide><SlideNote>n</SlideNote></Slide>",
    ]);
  });

  it("gives up when the tags do not pair up", () => {
    expect(locateSlides("<Deck></Slide></Deck>")).toBeNull();
    expect(locateSlides("<Deck><Slide><Slide>x</Slide></Slide></Deck>")).toBeNull();
    expect(locateSlides("<Deck><Slide>x</Slide><Slide>open")).toBeNull();
    expect(locateSlides("<Deck><Slide /><Slide>x</Slide></Deck>")).toBeNull();
    // A stray closing tag (in a string) after a complete slide
    expect(locateSlides('<Deck><Slide>a</Slide>{"</Slide>"}<Slide /></Deck>')).toBeNull();
  });

  it("gives up when a range is not exactly its slide (a tag inside a string)", () => {
    // Pairs up, as many ranges as slides, but the first range runs into a string.
    const jsx =
      '<Deck><Slide layout="center" />{"</Slide>"}<Slide><Heading>B</Heading></Slide></Deck>';
    expect(parseSlideDeck(jsx).slides).toHaveLength(2);
    expect(locateSlides(jsx)).toBeNull();
    // A count that does not match the parsed slides
    expect(locateSlides('<Deck><Slide>{"</Slide><Slide>"}</Slide></Deck>')).toBeNull();
  });

  it("checks against the parse it is given", () => {
    const other = parseSlideDeck("<Deck><Slide>other</Slide></Deck>");
    expect(locateSlides("<Deck><Slide>mine</Slide></Deck>", other)).toBeNull();
    expect(locateDeck("<Deck><Slide>mine</Slide></Deck>", other)).toBeNull();
    expect(located().ranges).toHaveLength(3);
  });
});

describe("extractModelJsx", () => {
  it("takes the JSX out of prose, fences and reasoning", () => {
    expect(extractModelJsx("<Slide>A</Slide>")).toBe("<Slide>A</Slide>");
    expect(extractModelJsx("Here it is:\n<Slide>A</Slide>\nDone.")).toBe("<Slide>A</Slide>");
    expect(extractModelJsx("Use <Slide> like this:\n```jsx\n<Slide>A</Slide>\n```\nok >")).toBe(
      "<Slide>A</Slide>",
    );
    expect(extractModelJsx("```\n<Slide>A</Slide>")).toBe("<Slide>A</Slide>");
    expect(extractModelJsx("<think>maybe <Slide>x</Slide></think>\n<Slide>B</Slide>")).toBe(
      "<Slide>B</Slide>",
    );
    expect(extractModelJsx("</think><Slide>D</Slide>")).toBe("<Slide>D</Slide>");
    expect(extractModelJsx("<think>a</think><think>b</think><Slide>C</Slide>")).toBe(
      "<Slide>C</Slide>",
    );
  });

  it("returns nothing when there is no JSX", () => {
    expect(extractModelJsx("I cannot do that.")).toBe("");
    expect(extractModelJsx("a > b < c")).toBe("");
    expect(extractModelJsx("x <")).toBe("");
    expect(extractModelJsx("no tags here >")).toBe("");
  });
});

describe("applySlideEdit", () => {
  it("replaces the target slide and leaves every other byte alone", () => {
    const res = applySlideEdit(
      located(),
      [1],
      "```jsx\n<Slide><Heading>課題</Heading><List><Item>速い</Item></List></Slide>\n```",
    );
    expect(res).toEqual({
      ok: true,
      jsx: DECK.replace(
        PROBLEM,
        "<Slide><Heading>課題</Heading><List><Item>速い</Item></List></Slide>",
      ),
      changed: true,
      slideCount: 3,
    });
  });

  it("says when the model gave the slide back unchanged", () => {
    const res = applySlideEdit(located(), [2], END);
    expect(res).toMatchObject({ ok: true, changed: false, jsx: DECK });
  });

  it("splits one slide into several, in order", () => {
    const res = applySlideEdit(
      located(),
      [1],
      "<Slide><Heading>課題 1</Heading></Slide>\n\n<Slide><Heading>課題 2</Heading></Slide>",
    );
    expect(res).toMatchObject({ ok: true, changed: true, slideCount: 4 });
    const jsx = res.ok ? res.jsx : "";
    expect(jsx).toContain(
      "<Slide><Heading>課題 1</Heading></Slide>\n<Slide><Heading>課題 2</Heading></Slide>",
    );
    expect(parseSlideDeck(jsx).slides.map((s) => JSON.stringify(s.children))).toHaveLength(4);
    expect(locateSlides(jsx)!.map((r) => jsx.slice(r.start, r.end))).toEqual([
      COVER,
      "<Slide><Heading>課題 1</Heading></Slide>",
      "<Slide><Heading>課題 2</Heading></Slide>",
      END,
    ]);
  });

  it("accepts a reply wrapped in a Deck", () => {
    const res = applySlideEdit(
      located(),
      [0],
      '<Deck title="x"><Slide><Heading>新しい表紙</Heading></Slide></Deck>',
    );
    expect(res).toMatchObject({
      ok: true,
      jsx: DECK.replace(COVER, "<Slide><Heading>新しい表紙</Heading></Slide>"),
    });
  });

  it("caps a split at MAX_SLIDES_PER_TARGET", () => {
    const slides = (n: number) =>
      Array.from({ length: n }, (_, i) => `<Slide><Heading>${i}</Heading></Slide>`).join("");
    expect(applySlideEdit(located(), [1], slides(MAX_SLIDES_PER_TARGET))).toMatchObject({
      ok: true,
      slideCount: 2 + MAX_SLIDES_PER_TARGET,
    });
    expect(applySlideEdit(located(), [1], slides(MAX_SLIDES_PER_TARGET + 1))).toEqual({
      ok: false,
      error: "invalid_output",
      detail: `expected 1-${MAX_SLIDES_PER_TARGET} slides, got ${MAX_SLIDES_PER_TARGET + 1}`,
    });
  });

  it("replaces several targets one for one", () => {
    const res = applySlideEdit(
      located(),
      [0, 2],
      "<Slide><Heading>新 0</Heading></Slide><Slide><Heading>新 2</Heading></Slide>",
    );
    expect(res).toMatchObject({
      ok: true,
      slideCount: 3,
      jsx: DECK.replace(COVER, "<Slide><Heading>新 0</Heading></Slide>").replace(
        END,
        "<Slide><Heading>新 2</Heading></Slide>",
      ),
    });
    expect(applySlideEdit(located(), [0, 2], "<Slide><Heading>新</Heading></Slide>")).toEqual({
      ok: false,
      error: "invalid_output",
      detail: "expected 2 slides, got 1",
    });
    expect(
      applySlideEdit(located(), [0, 2], "<Slide>a</Slide><Slide>b</Slide><Slide>c</Slide>"),
    ).toMatchObject({ ok: false, detail: "expected 2 slides, got 3" });
  });

  it("refuses replies that are not clean slides", () => {
    expect(applySlideEdit(located(), [1], "<Slide><div>raw</div></Slide>")).toMatchObject({
      ok: false,
      error: "invalid_output",
      detail: expect.stringContaining("div"),
    });
    // Truncated: the reply ran out mid-slide
    expect(applySlideEdit(located(), [1], "<Slide><Heading>途中")).toMatchObject({
      ok: false,
      error: "invalid_output",
      detail: expect.stringContaining("Unclosed"),
    });
    // At most three errors are quoted
    const res = applySlideEdit(located(), [1], "<Slide><a /><b /><i /><u /></Slide>");
    expect(res.ok ? "" : res.detail.split(" / ")).toHaveLength(3);
    for (const reply of [
      "<Heading>見出しだけ</Heading>",
      "ごめんなさい",
      '<Slide layout="center" />{"</Slide>"}',
    ]) {
      expect(applySlideEdit(located(), [1], reply)).toEqual({
        ok: false,
        error: "invalid_output",
        detail: "the reply holds no complete <Slide> elements",
      });
    }
  });
});

describe("verifyEditedDeck", () => {
  const base = parseSlideDeck(DECK);

  it("accepts a deck holding exactly the intended slides", () => {
    expect(verifyEditedDeck(base, DECK, base.slides)).toEqual({
      ok: true,
      jsx: DECK,
      changed: false,
      slideCount: 3,
    });
    const shorter = `<Deck title="発表" theme="noel">${COVER}${END}</Deck>`;
    expect(verifyEditedDeck(base, shorter, [base.slides[0]!, base.slides[2]!])).toMatchObject({
      ok: true,
      changed: true,
      slideCount: 2,
    });
  });

  it("refuses other slides, or a new error", () => {
    const failed = {
      ok: false,
      error: "verify_failed",
      detail: "the edited deck did not parse back as intended",
    };
    expect(verifyEditedDeck(base, DECK.replace("以上", "以下"), base.slides)).toEqual(failed);
    expect(verifyEditedDeck(base, DECK.replace("</Deck>", "<span /></Deck>"), base.slides)).toEqual(
      failed,
    );
    // An error the base already had is not new
    const withError = DECK.replace("</Deck>", "<span /></Deck>");
    const flawed = parseSlideDeck(withError);
    expect(verifyEditedDeck(flawed, withError, flawed.slides)).toMatchObject({ ok: true });
  });
});

describe("applyDeckEdit", () => {
  it("takes the whole Deck out of the reply", () => {
    const next = `<Deck title="発表" theme="noel">${COVER}${END}</Deck>`;
    expect(applyDeckEdit(DECK, `修正しました。\n\`\`\`jsx\n${next}\n\`\`\``)).toEqual({
      ok: true,
      jsx: next,
      changed: true,
      slideCount: 2,
    });
    expect(applyDeckEdit(DECK, `${DECK}\nトレーラー >`)).toEqual({
      ok: true,
      jsx: DECK,
      changed: false,
      slideCount: 3,
    });
  });

  it("refuses a reply without a complete, clean Deck", () => {
    const noDeck = {
      ok: false,
      error: "invalid_output",
      detail: "the reply holds no complete <Deck>",
    };
    expect(applyDeckEdit(DECK, "<Slide>x</Slide>")).toEqual(noDeck);
    expect(applyDeckEdit(DECK, "<Slide>x</Slide></Deck>")).toEqual(noDeck);
    expect(applyDeckEdit(DECK, '<Deck title="t"><Slide>x</Slide>')).toEqual(noDeck);
    expect(applyDeckEdit(DECK, "<Deck><Slide><div /></Slide></Deck>")).toMatchObject({
      ok: false,
      error: "invalid_output",
      detail: expect.stringContaining("div"),
    });
    expect(applyDeckEdit(DECK, "<Deck><Heading>x</Heading></Deck>")).toEqual({
      ok: false,
      error: "invalid_output",
      detail: "the reply holds no complete <Slide> elements",
    });
  });
});
