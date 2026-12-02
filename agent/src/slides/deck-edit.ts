import { createParser, type ElementNode, type Node } from "@ingenui/incremental-jsx-parser/core";
import { extractDeckFromAst } from "./adapter";
import { createSlideSchemaChecks } from "./schema";

/**
 * Applying a model's edit to a deck's JSX source without trusting it.
 *
 * The parser's nodes carry no source offsets, so slides are found in the source by their tags,
 * and a range is used only once its text parses to exactly the slide the whole deck holds there.
 * The spliced deck is then parsed again and must hold exactly the intended slides, with no new
 * error. Anything else is refused and the deck stays as it was.
 */

/** `[start, end)` of one `<Slide …>…</Slide>` in the source; its closing tag starts at `close`. */
interface SlideRange {
  start: number;
  close: number;
  end: number;
}

export interface ParsedDeck {
  tree: readonly Node[];
  slides: readonly ElementNode[];
  errors: string[];
}

/** How many slides one targeted slide may become (a split); more is a whole-deck rewrite. */
export const MAX_SLIDES_PER_TARGET = 4;

export type DeckEditFailure =
  /** The model's reply is not clean JSX of the expected shape. */
  | "invalid_output"
  /** The deck's slides could not be found in its source, so slide scope cannot apply. */
  | "locate_failed"
  /** The spliced deck did not parse back to what was intended. */
  | "verify_failed";

export type DeckEditResult =
  | { ok: true; jsx: string; changed: boolean; slideCount: number }
  | { ok: false; error: DeckEditFailure; detail: string };

let checks: ReturnType<typeof createSlideSchemaChecks> | undefined;

export function parseSlideDeck(source: string): ParsedDeck {
  const errors: string[] = [];
  const parser = createParser({
    mismatchedTag: "autoclose",
    checks: (checks ??= createSlideSchemaChecks()),
    onJsxError(err) {
      errors.push(err.message);
    },
  });
  parser.write(source);
  parser.end();
  const tree = parser.getTree();
  return { tree, slides: extractDeckFromAst(tree).slides, errors };
}

function canonical(nodes: readonly Node[]): string {
  return JSON.stringify(nodes, (key, value: unknown) => (key === "id" ? undefined : value));
}

const SLIDE_TAG = /<Slide(?=[\s/>])|<\/Slide\s*>/g;

/**
 * Whether `range` is exactly `slide`: up to its closing tag the text is that slide and nothing
 * else, still open (so the closing tag is the one that closes it, not one inside a string).
 * Ending the parse there closes the slide just as the closing tag would.
 */
function isExactly(source: string, range: SlideRange, slide: ElementNode): boolean {
  const parser = createParser();
  parser.write(source.slice(range.start, range.close));
  const opened = parser.getTree()[0] as ElementNode;
  if (opened.status !== "open") return false;
  parser.end();
  return canonical(parser.getTree()) === canonical([slide]);
}

/**
 * Where each of `deck`'s slides is written in `source`, in order, or null when that cannot be
 * told for certain: the tags do not pair up (a self-closing slide), or a range's text is not
 * exactly its slide (a tag written inside a string).
 */
export function locateSlides(
  source: string,
  deck: ParsedDeck = parseSlideDeck(source),
): SlideRange[] | null {
  // Tags that do not pair up (a stray closing tag, a self-closing slide) give a range that is
  // not exactly a slide, or a count that does not match; both are refused below.
  const ranges: SlideRange[] = [];
  let open = 0;
  for (const m of source.matchAll(SLIDE_TAG)) {
    if (m[0].startsWith("</"))
      ranges.push({ start: open, close: m.index, end: m.index + m[0].length });
    else open = m.index;
  }
  if (ranges.length !== deck.slides.length) return null;
  return ranges.every((r, i) => isExactly(source, r, deck.slides[i]!)) ? ranges : null;
}

/**
 * The JSX in a model's reply: after any reasoning block, inside the first code fence if there is
 * one (even an unterminated one), from the first `<` to the last `>`.
 */
export function extractModelJsx(output: string): string {
  let text = output;
  const thinkEnd = text.lastIndexOf("</think>");
  if (thinkEnd >= 0) text = text.slice(thinkEnd + "</think>".length);
  const fence = /```[^\n]*\n([\s\S]*?)(?:```|$)/.exec(text);
  if (fence) text = fence[1]!;
  const start = text.indexOf("<");
  const end = text.lastIndexOf(">");
  // With no `>` after the `<`, the slice is empty.
  return start >= 0 ? text.slice(start, end + 1) : "";
}

function failure(error: DeckEditFailure, detail: string): DeckEditResult {
  return { ok: false, error, detail };
}

/** The slides of a reply that must parse cleanly and hold at least one exactly-located slide. */
function cleanSlides(
  fragment: string,
): { ok: true; slides: readonly ElementNode[]; sources: string[] } | { ok: false; detail: string } {
  const parsed = parseSlideDeck(fragment);
  if (parsed.errors.length > 0) {
    return { ok: false, detail: parsed.errors.slice(0, 3).join(" / ") };
  }
  const ranges = locateSlides(fragment, parsed);
  if (!ranges || ranges.length === 0) {
    return { ok: false, detail: "the reply holds no complete <Slide> elements" };
  }
  return {
    ok: true,
    slides: parsed.slides,
    sources: ranges.map((r) => fragment.slice(r.start, r.end)),
  };
}

/**
 * Accept `jsx` as the edit of `base` only if it parses to exactly the `expected` slides and has
 * no more errors than `base` had.
 */
export function verifyEditedDeck(
  base: ParsedDeck,
  jsx: string,
  expected: readonly ElementNode[],
): DeckEditResult {
  const result = parseSlideDeck(jsx);
  if (
    canonical(result.slides) !== canonical(expected) ||
    result.errors.length > base.errors.length
  ) {
    return failure("verify_failed", "the edited deck did not parse back as intended");
  }
  return {
    ok: true,
    jsx,
    changed: canonical(expected) !== canonical(base.slides),
    slideCount: expected.length,
  };
}

/** A deck read once for slide-scope edits: its source, its parse and where its slides are. */
export interface LocatedDeck {
  jsx: string;
  deck: ParsedDeck;
  ranges: readonly SlideRange[];
}

/** `jsx` read for slide-scope edits, or null when its slides cannot be located exactly. */
export function locateDeck(
  jsx: string,
  deck: ParsedDeck = parseSlideDeck(jsx),
): LocatedDeck | null {
  const ranges = locateSlides(jsx, deck);
  return ranges ? { jsx, deck, ranges } : null;
}

/**
 * Replace the slides at `targets` (ascending, distinct, in range) with the slides in the model's
 * reply: one each, or, for a single target, up to {@link MAX_SLIDES_PER_TARGET} (a split).
 */
export function applySlideEdit(
  base: LocatedDeck,
  targets: readonly number[],
  modelOutput: string,
): DeckEditResult {
  const { deck: baseDeck, ranges: baseRanges } = base;

  const reply = cleanSlides(extractModelJsx(modelOutput));
  if (!reply.ok) return failure("invalid_output", reply.detail);
  const count = reply.slides.length;
  const single = targets.length === 1;
  if (single ? count > MAX_SLIDES_PER_TARGET : count !== targets.length) {
    const wanted = single ? `1-${MAX_SLIDES_PER_TARGET}` : String(targets.length);
    return failure("invalid_output", `expected ${wanted} slides, got ${count}`);
  }

  // What each target becomes: all the new slides for a single target, else one each.
  const group = <T>(items: readonly T[], k: number): readonly T[] => (single ? items : [items[k]!]);
  const expected = baseDeck.slides.flatMap((slide, i) => {
    const k = targets.indexOf(i);
    return k < 0 ? [slide] : group(reply.slides, k);
  });
  let jsx = base.jsx;
  for (let k = targets.length - 1; k >= 0; k--) {
    const range = baseRanges[targets[k]!]!;
    jsx = jsx.slice(0, range.start) + group(reply.sources, k).join("\n") + jsx.slice(range.end);
  }
  return verifyEditedDeck(baseDeck, jsx, expected);
}

/** Replace the whole deck with the `<Deck>` in the model's reply. */
export function applyDeckEdit(base: string, modelOutput: string): DeckEditResult {
  const fragment = extractModelJsx(modelOutput);
  const start = fragment.indexOf("<Deck");
  const end = fragment.lastIndexOf("</Deck>");
  if (start < 0 || end < start) {
    return failure("invalid_output", "the reply holds no complete <Deck>");
  }
  const jsx = fragment.slice(start, end + "</Deck>".length);
  const reply = cleanSlides(jsx);
  if (!reply.ok) return failure("invalid_output", reply.detail);
  return { ok: true, jsx, changed: jsx !== base, slideCount: reply.slides.length };
}
