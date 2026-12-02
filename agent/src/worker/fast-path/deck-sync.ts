import { MAX_INPUT_CHARS } from "../../protocol";

/**
 * Keeping the deep path in step with the deck: Claude resumes its own session, whose last deck
 * predates any quick edit, or has no session to resume at all, so the next run's instruction
 * carries the deck as it is now.
 */

/** The run's instruction reaches it through the relay as its first input, which holds this much. */
export const RUN_INSTRUCTION_MAX_CHARS = MAX_INPUT_CHARS;

/**
 * Why the next run's Claude has not seen the current deck: it changed after the checkpoint it
 * resumes (quick edits, or a run that did not save its session), or there is no checkpoint
 * (never saved, dropped, or expired).
 */
export type DeckGap = "edited" | "unrestored";

const GAPS: Record<DeckGap, { note: string; include: string; tooLarge: string }> = {
  edited: {
    note: "[Deck changed outside this session] The slide deck changed after your last checkpoint.",
    include: "This is the current deck; revise it, not the one you last wrote:",
    tooLarge:
      "so the deck you last wrote is out of date: before revising it, tell the user so and write the complete deck afresh from their instructions.",
  },
  unrestored: {
    note: "[Session not restored] Your earlier session in this conversation could not be restored, so you do not remember it.",
    include: "This is the deck as it stands; revise it:",
    tooLarge:
      "so you cannot see it: tell the user so and write the complete deck afresh from their instructions.",
  },
};

/** `prompt`, preceded by the current deck and a note saying why the run is shown it. */
export function withCurrentDeck(
  prompt: string,
  jsx: string,
  gap: DeckGap,
  maxChars = RUN_INSTRUCTION_MAX_CHARS,
): string {
  const { note, include, tooLarge } = GAPS[gap];
  const full = `${note} ${include}\n\n\`\`\`jsx\n${jsx}\n\`\`\`\n\n${prompt}`;
  if (full.length <= maxChars) return full;
  const noted = `${note} It is too large to include here (${jsx.length} characters), ${tooLarge}\n\n${prompt}`;
  // The instruction itself may already fill the input; it must still reach the run.
  return noted.length <= maxChars ? noted : prompt;
}
