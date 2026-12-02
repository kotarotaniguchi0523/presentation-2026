import { MAX_INPUT_CHARS } from "../../protocol";

/**
 * Keeping the deep path in step with quick edits: Claude resumes its own session, whose last deck
 * predates any quick edit, so the next run's instruction carries the deck as it is now.
 */

/** The run's instruction reaches it through the relay as its first input, which holds this much. */
export const RUN_INSTRUCTION_MAX_CHARS = MAX_INPUT_CHARS;

const NOTE =
  "[Deck edited outside this session] Quick edits changed the slide deck after your last checkpoint.";

/** `prompt`, preceded by the current deck and a note saying it was edited outside the session. */
export function withEditedDeck(
  prompt: string,
  jsx: string,
  maxChars = RUN_INSTRUCTION_MAX_CHARS,
): string {
  const full = `${NOTE} This is the current deck; revise it, not the one you last wrote:\n\n\`\`\`jsx\n${jsx}\n\`\`\`\n\n${prompt}`;
  if (full.length <= maxChars) return full;
  const noted = `${NOTE} It is too large to include here (${jsx.length} characters), so the deck you last wrote is out of date: before revising it, tell the user so and write the complete deck afresh from their instructions.\n\n${prompt}`;
  // The instruction itself may already fill the input; it must still reach the run.
  return noted.length <= maxChars ? noted : prompt;
}
