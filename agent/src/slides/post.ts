import * as v from "valibot";

/**
 * An X post as a deck shows it: the text, who wrote it and when, read from X's oEmbed by the
 * Worker. Text only — X's widgets.js and the markup oEmbed hands back never reach a page.
 */
const PostCardSchema = v.object({
  id: v.pipe(v.string(), v.digits(), v.maxLength(25)),
  authorName: v.pipe(v.string(), v.maxLength(100)),
  authorHandle: v.pipe(v.string(), v.regex(/^\w{1,15}$/)),
  text: v.pipe(v.string(), v.maxLength(1200)),
  date: v.pipe(v.string(), v.maxLength(40)),
});
export type PostCard = v.InferOutput<typeof PostCardSchema>;

/** Posts resolved for one deck; the rest show the link alone. */
export const MAX_POSTS_PER_DECK = 12;

export const PostCardListSchema = v.pipe(v.array(PostCardSchema), v.maxLength(MAX_POSTS_PER_DECK));

export interface PostRef {
  id: string;
  handle: string;
  /** The post on x.com, whichever of X's hosts the deck named. */
  url: string;
}

const POST_URL =
  /^https:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/(\w{1,15})\/status(?:es)?\/(\d{1,25})\/?(?:[?#][^\s]*)?$/i;

/** A post URL on x.com or twitter.com, or null for anything else. */
export function parsePostUrl(raw: unknown): PostRef | null {
  if (typeof raw !== "string") return null;
  const match = POST_URL.exec(raw.trim());
  if (!match?.[1] || !match[2]) return null;
  const [, handle, id] = match;
  return { id, handle, url: `https://x.com/${handle}/status/${id}` };
}

const POST_ELEMENT_URL = /<Post\b[^>]*?\burl=\{?\s*(["'])([^"'\n]{1,300})\1/g;

/**
 * The posts a deck's JSX names in `<Post url>`, once each, in order. Only closed attribute values
 * count, so a URL still streaming in is not resolved half-written.
 */
export function findPostRefs(jsx: string): PostRef[] {
  const refs = new Map<string, PostRef>();
  for (const match of jsx.matchAll(POST_ELEMENT_URL)) {
    const ref = parsePostUrl(match[2]);
    if (ref && !refs.has(ref.id)) refs.set(ref.id, ref);
    if (refs.size >= MAX_POSTS_PER_DECK) break;
  }
  return [...refs.values()];
}
