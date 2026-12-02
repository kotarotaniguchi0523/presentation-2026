/**
 * Keeping the deep path in step with quick edits: Claude resumes its own session, whose last deck
 * predates any quick edit, so the next run is handed the deck as it is now.
 */

/**
 * GitHub accepts at most 65,535 characters of `workflow_dispatch` inputs in all; this leaves room
 * for the others (issue number, repositories, socket URL, aw_context).
 */
export const DISPATCH_PROMPT_MAX_CHARS = 60_000;

const NOTE =
  "[Deck edited outside this session] Quick edits changed the slide deck after your last checkpoint.";

/** `prompt`, preceded by the current deck and a note saying it was edited outside the session. */
export function withEditedDeck(
  prompt: string,
  jsx: string,
  maxChars = DISPATCH_PROMPT_MAX_CHARS,
): string {
  const full = `${NOTE} This is the current deck; revise it, not the one you last wrote:\n\n\`\`\`jsx\n${jsx}\n\`\`\`\n\n${prompt}`;
  if (full.length <= maxChars) return full;
  return `${NOTE} It is too large to include here (${jsx.length} characters), so the deck you last wrote is out of date: before revising it, tell the user so and write the complete deck afresh from their instructions.\n\n${prompt}`;
}
