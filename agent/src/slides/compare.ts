import { createParser, type ElementNode, type Node } from "@ingenui/incremental-jsx-parser/core";
import { extractDeckFromAst } from "./adapter";
import { createSlideSchemaChecks, type AllowedTheme } from "./schema";

export interface PromptCandidateInput {
  label: string;
  prompt: string;
  jsx: string;
}

interface SlideCandidateSummary {
  label: string;
  prompt: string;
  title: string;
  theme: AllowedTheme;
  slideCount: number;
  headings: string[];
  componentCounts: Record<string, number>;
  errorCount: number;
  errors: string[];
  charCount: number;
}

export interface SlideDeckComparisonResult {
  left: SlideCandidateSummary;
  right: SlideCandidateSummary;
  diff: {
    slideCountDelta: number;
    errorCountDelta: number;
    sharedHeadings: string[];
    onlyInLeftHeadings: string[];
    onlyInRightHeadings: string[];
  };
}

function collectText(nodes: readonly Node[]): string {
  let out = "";
  for (const n of nodes) {
    if (n.kind === "text") out += n.value;
    else if (n.kind === "element" || n.kind === "fragment") out += collectText(n.children);
  }
  return out;
}

function walkComponents(nodes: readonly Node[], counts: Record<string, number>): void {
  for (const n of nodes) {
    if (n.kind === "element") {
      counts[n.tag] = (counts[n.tag] ?? 0) + 1;
      walkComponents(n.children, counts);
    } else if (n.kind === "fragment") {
      walkComponents(n.children, counts);
    }
  }
}

/** The text of the slide's first non-empty `<Heading>`, or "Slide N". */
export function extractHeading(slide: ElementNode, index: number): string {
  for (const child of slide.children) {
    if (child.kind === "element" && child.tag === "Heading") {
      const text = collectText(child.children).trim();
      if (text) return text;
    }
  }
  return `Slide ${index + 1}`;
}

function analyzeSlideCandidate(candidate: PromptCandidateInput): SlideCandidateSummary {
  const errors: string[] = [];
  const parser = createParser({
    mismatchedTag: "autoclose",
    checks: createSlideSchemaChecks(),
    onJsxError(err) {
      if (errors.length < 20) errors.push(err.message);
    },
  });
  parser.write(candidate.jsx);
  parser.end();

  const tree = parser.getTree();
  const extracted = extractDeckFromAst(tree);
  const componentCounts: Record<string, number> = {};
  walkComponents(tree, componentCounts);

  return {
    label: candidate.label,
    prompt: candidate.prompt,
    title: extracted.title ?? "",
    theme: extracted.theme,
    slideCount: extracted.slides.length,
    headings: extracted.slides.map((s, i) => extractHeading(s, i)),
    componentCounts,
    errorCount: errors.length,
    errors,
    charCount: candidate.jsx.length,
  };
}

/**
 * Compare two slide JSX decks produced by different prompts/revisions using `ingenui`'s core parser.
 */
export function compareSlideDecks(
  leftInput: PromptCandidateInput,
  rightInput: PromptCandidateInput,
): SlideDeckComparisonResult {
  const left = analyzeSlideCandidate(leftInput);
  const right = analyzeSlideCandidate(rightInput);
  const leftSet = new Set(left.headings);
  const rightSet = new Set(right.headings);

  return {
    left,
    right,
    diff: {
      slideCountDelta: right.slideCount - left.slideCount,
      errorCountDelta: right.errorCount - left.errorCount,
      sharedHeadings: left.headings.filter((h) => rightSet.has(h)),
      onlyInLeftHeadings: left.headings.filter((h) => !rightSet.has(h)),
      onlyInRightHeadings: right.headings.filter((h) => !leftSet.has(h)),
    },
  };
}
