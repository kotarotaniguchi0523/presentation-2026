import type { ElementNode } from "@ingenui/incremental-jsx-parser/core";
import type { SlideLayoutIssue } from "../../protocol";
import { extractHeading } from "../../slides/compare";
import { formatSlideJsxContract } from "../../slides/schema";

/** What a quick edit sends a provider: the contract, the material and the instruction. */
export interface QuickEditPrompt {
  system: string;
  user: string;
  maxOutputTokens: number;
}

/** Room for a few rewritten slides (a slide of Japanese JSX is a few hundred tokens). */
const SLIDE_SCOPE_MAX_TOKENS = 4096;
/** Room for a whole deck of typical length; a longer reply is cut off and refused. */
const DECK_SCOPE_MAX_TOKENS = 16_384;

const SHARED_RULES = [
  "You make small, precise edits to a presentation written in the JSX below.",
  "Change only what the instruction asks for and keep everything else exactly as written.",
  "Write slide text in the language the deck already uses (usually Japanese).",
  "Keep each slide readable on a 1920x1080 canvas: one <Heading>, at most 3-4 short <Item>s or one table, code block or comparison.",
  "Reply with JSX only: no explanation, no Markdown and no code fences.",
];

function system(rules: readonly string[]): string {
  return `${[...SHARED_RULES, ...rules].map((r) => `- ${r}`).join("\n")}\n\n${formatSlideJsxContract()}`;
}

function layoutSection(issues: readonly SlideLayoutIssue[]): string {
  if (issues.length === 0) return "";
  const lines = issues.map((i) => `- Slide ${i.slideIndex + 1} (${i.kind}): ${i.message}`);
  return `\n\n## Layout problems the browser measured\n${lines.join("\n")}`;
}

/** Rewrite the slides at `targets`; `sources` are their JSX, `slides` the whole deck's. */
export function buildSlideEditPrompt(params: {
  slides: readonly ElementNode[];
  targets: readonly number[];
  sources: readonly string[];
  instruction: string;
  layoutIssues: readonly SlideLayoutIssue[];
}): QuickEditPrompt {
  const { slides, targets } = params;
  const outline = slides
    .map((s, i) => `${i + 1}. ${extractHeading(s, i)}${targets.includes(i) ? "  <- edit" : ""}`)
    .join("\n");
  const material = targets.map((t, k) => `### Slide ${t + 1}\n${params.sources[k]}`).join("\n\n");
  const shape =
    targets.length === 1
      ? "Reply with the edited <Slide> element. If the instruction asks to split it, reply with up to 4 <Slide> elements in order."
      : `Reply with exactly ${targets.length} edited <Slide> elements, one for each slide above, in the same order.`;
  return {
    system: system([
      "You are given some slides of a deck. Reply with those slides edited, as <Slide> elements, and nothing else: no <Deck> and no other slides.",
      "Keep each slide's layout and path props unless the instruction asks to change them.",
    ]),
    user: `## Deck outline (for context; do not reproduce it)\n${outline}\n\n## Slides to edit\n${material}${layoutSection(params.layoutIssues)}\n\n## Instruction\n${params.instruction}\n\n${shape}`,
    maxOutputTokens: SLIDE_SCOPE_MAX_TOKENS,
  };
}

/** Rewrite the whole deck. */
export function buildDeckEditPrompt(params: {
  jsx: string;
  instruction: string;
  layoutIssues: readonly SlideLayoutIssue[];
}): QuickEditPrompt {
  return {
    system: system([
      "You are given a whole deck. Reply with the complete edited <Deck>, keeping its title and theme unless the instruction asks to change them.",
    ]),
    user: `## Deck\n${params.jsx}${layoutSection(params.layoutIssues)}\n\n## Instruction\n${params.instruction}\n\nReply with the complete edited <Deck> element.`,
    maxOutputTokens: DECK_SCOPE_MAX_TOKENS,
  };
}
