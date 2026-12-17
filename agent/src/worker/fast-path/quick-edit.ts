import type { ViewContext } from "../../protocol";
import {
  applyDeckEdit,
  applySlideEdit,
  locateDeck,
  parseSlideDeck,
  type DeckEditFailure,
  type LocatedDeck,
} from "../../slides/deck-edit";
import { buildDeckEditPrompt, buildSlideEditPrompt, type QuickEditPrompt } from "./prompt";
import type { FastPathProvider } from "./providers";

/** Slides with layout problems edited in one slide-scope call; the rest wait for the next one. */
export const MAX_TARGET_SLIDES = 4;
/** Well inside the DO's 60 s claim, so a slow model is abandoned before its claim runs out. */
const QUICK_EDIT_TIMEOUT_MS = 45_000;

export type QuickEditScope = "slide" | "deck";

export type QuickEditFailure =
  | DeckEditFailure
  /** There is no deck to edit yet. */
  | "no_deck"
  /** The viewed slide is not in the deck (the page was showing an older revision). */
  | "slide_out_of_range"
  /** Slide scope without the slide in view. */
  | "no_slide_in_view"
  /**
   * The deck's slides could not be found in its source for certain (a `<Slide>` tag written
   * inside a string, say), so slide scope cannot apply; whole-deck scope still can.
   */
  | "locate_failed"
  /** The model call failed. */
  | "provider_failed"
  /** The model did not finish in time. */
  | "provider_timeout";

export type QuickEditOutcome =
  | {
      ok: true;
      jsx: string;
      /** False when the model gave the slides back unchanged: there is nothing to commit. */
      changed: boolean;
      scope: QuickEditScope;
      targets: number[];
      summary: string;
    }
  | { ok: false; error: QuickEditFailure; detail: string };

export interface QuickEditInput {
  jsx: string;
  instruction: string;
  /**
   * "deck" rewrites the whole deck; otherwise (the default) the viewed slide, or the slides with
   * layout problems, which needs `viewContext`.
   */
  scope?: QuickEditScope;
  viewContext?: ViewContext;
}

/**
 * The slides a slide-scope edit rewrites: those with measured layout problems when the request
 * carries any (the layout fix), else the slide being viewed.
 */
export function quickEditTargets(viewContext: ViewContext): number[] {
  const issueSlides = (viewContext.layoutIssues ?? []).map((i) => i.slideIndex);
  if (issueSlides.length === 0) return [viewContext.slideIndex];
  return [...new Set(issueSlides)].sort((a, b) => a - b).slice(0, MAX_TARGET_SLIDES);
}

function providerLabel(provider: FastPathProvider): string {
  const name = { "workers-ai": "Workers AI", gemini: "Gemini", claude: "Claude" }[provider.id];
  return `${name} ${provider.model}`;
}

async function collect(
  provider: FastPathProvider,
  prompt: QuickEditPrompt,
  timeoutMs: number,
): Promise<{ ok: true; text: string } | { ok: false; error: QuickEditFailure; detail: string }> {
  const signal = AbortSignal.timeout(timeoutMs);
  let text = "";
  try {
    for await (const delta of provider.streamSlideEdit({ ...prompt, signal })) {
      text += delta;
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, error: signal.aborted ? "provider_timeout" : "provider_failed", detail };
  }
  return { ok: true, text };
}

/**
 * Ask `provider` for the edit and apply it to `input.jsx`, validated. The result is the whole new
 * deck, ready to commit at once: a reply is checked as a whole before anything is shown, so a
 * half-written or invalid slide never reaches the preview.
 */
export async function runQuickEdit(
  provider: FastPathProvider,
  input: QuickEditInput,
  options: { timeoutMs?: number; now?: () => number } = {},
): Promise<QuickEditOutcome> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const base = parseSlideDeck(input.jsx);
  if (base.slides.length === 0) {
    return { ok: false, error: "no_deck", detail: "there is no slide to edit yet" };
  }
  const layoutIssues = input.viewContext?.layoutIssues ?? [];

  // Slide scope (the default) needs to know which slides, and where they are written. The whole
  // deck is rewritten only when asked for: it costs far more and replaces every slide.
  let targets: number[] = [];
  let located: LocatedDeck | null = null;
  if (input.scope !== "deck") {
    if (!input.viewContext) {
      return {
        ok: false,
        error: "no_slide_in_view",
        detail: "a slide-scope edit needs the slide in view (viewContext)",
      };
    }
    targets = quickEditTargets(input.viewContext);
    if (targets.some((t) => t >= base.slides.length)) {
      return {
        ok: false,
        error: "slide_out_of_range",
        detail: `slide ${Math.max(...targets) + 1} is not in the ${base.slides.length}-slide deck`,
      };
    }
    located = locateDeck(input.jsx, base);
    if (!located) {
      return {
        ok: false,
        error: "locate_failed",
        detail:
          "the deck's slides could not be told apart in its source; edit the whole deck instead",
      };
    }
  }

  const prompt = located
    ? buildSlideEditPrompt({
        slides: base.slides,
        targets,
        sources: targets.map((t) =>
          input.jsx.slice(located.ranges[t]!.start, located.ranges[t]!.end),
        ),
        instruction: input.instruction,
        layoutIssues,
      })
    : buildDeckEditPrompt({ jsx: input.jsx, instruction: input.instruction, layoutIssues });
  const reply = await collect(provider, prompt, options.timeoutMs ?? QUICK_EDIT_TIMEOUT_MS);
  if (!reply.ok) return reply;
  const edit = located
    ? applySlideEdit(located, targets, reply.text)
    : applyDeckEdit(input.jsx, reply.text);
  if (!edit.ok) return edit;

  const seconds = ((now() - startedAt) / 1000).toFixed(1);
  const what = located
    ? `スライド ${targets.map((t) => t + 1).join("・")} を修正しました`
    : "デッキ全体を修正しました";
  const count =
    edit.slideCount === base.slides.length
      ? ""
      : `（${base.slides.length} 枚 → ${edit.slideCount} 枚）`;
  return {
    ok: true,
    jsx: edit.jsx,
    changed: edit.changed,
    scope: located ? "slide" : "deck",
    targets,
    summary: `⚡ クイック修正: ${what}${count} — ${providerLabel(provider)}・${seconds} 秒`,
  };
}
