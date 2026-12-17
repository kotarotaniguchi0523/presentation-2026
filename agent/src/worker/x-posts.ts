import * as v from "valibot";
import { MAX_POSTS_PER_DECK, type PostCard, type PostRef } from "../slides/post";
import { readPostMarkup, type PostMarkup } from "./post-markup";

/** X's oEmbed endpoint for posts (publish.twitter.com answers with a redirect here). */
const OEMBED_ENDPOINT = "https://publish.x.com/oembed";
const OEMBED_TIMEOUT_MS = 4000;
const MAX_OEMBED_BYTES = 64 * 1024;
const MAX_TEXT_LENGTH = 1200;
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_LIMIT = 256;

const OembedSchema = v.object({
  author_name: v.string(),
  author_url: v.string(),
  html: v.string(),
});

export interface PostResolverDeps {
  fetch?: typeof fetch;
  readMarkup?: (html: string) => Promise<PostMarkup>;
  now?: () => number;
}

/** Per isolate: the same deck is previewed, re-rendered and exported many times over. */
const cache = new Map<string, { card: PostCard; expires: number }>();

function handleFrom(authorUrl: string, fallback: string): string {
  try {
    const url = new URL(authorUrl);
    const handle = url.pathname.split("/")[1] ?? "";
    if (/^(?:www\.)?(?:x|twitter)\.com$/i.test(url.hostname) && /^\w{1,15}$/.test(handle)) {
      return handle;
    }
  } catch {
    // fall through to the handle the deck named
  }
  return fallback;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** At most `max` UTF-16 units (what the card schema counts), never splitting a character. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = "";
  for (const { segment } of graphemes.segment(text)) {
    if (out.length + segment.length > max - 1) break;
    out += segment;
  }
  return `${out}…`;
}

async function fetchCard(ref: PostRef, deps: Required<PostResolverDeps>): Promise<PostCard | null> {
  const query = new URLSearchParams({
    url: ref.url,
    omit_script: "1",
    dnt: "true",
    hide_thread: "1",
    hide_media: "1",
  });
  const res = await deps.fetch(`${OEMBED_ENDPOINT}?${query}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(OEMBED_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > MAX_OEMBED_BYTES) return null;
  const body = await res.text();
  if (body.length > MAX_OEMBED_BYTES) return null;

  const parsed = v.safeParse(OembedSchema, JSON.parse(body));
  if (!parsed.success) return null;
  const markup = await deps.readMarkup(parsed.output.html);
  if (!markup.text) return null;
  return {
    id: ref.id,
    authorName: clip(parsed.output.author_name.trim() || ref.handle, 100),
    authorHandle: handleFrom(parsed.output.author_url, ref.handle),
    text: clip(markup.text, MAX_TEXT_LENGTH),
    date: clip(markup.date, 40),
  };
}

async function resolveOne(
  ref: PostRef,
  deps: Required<PostResolverDeps>,
): Promise<PostCard | null> {
  const hit = cache.get(ref.id);
  if (hit && hit.expires > deps.now()) return hit.card;
  const card = await fetchCard(ref, deps).catch(() => null);
  if (!card) return null;
  cache.delete(ref.id);
  cache.set(ref.id, { card, expires: deps.now() + CACHE_TTL_MS });
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return card;
}

/**
 * Cards for the posts a deck names, through X's public oEmbed (no key). A post that cannot be
 * read — deleted, private, X unreachable — is left out, and the deck shows its link alone.
 */
export async function resolvePostCards(
  refs: readonly PostRef[],
  deps: PostResolverDeps = {},
): Promise<PostCard[]> {
  const full: Required<PostResolverDeps> = {
    fetch: deps.fetch ?? ((input, init) => fetch(input, init)),
    readMarkup: deps.readMarkup ?? readPostMarkup,
    now: deps.now ?? Date.now,
  };
  const cards = await Promise.all(
    refs.slice(0, MAX_POSTS_PER_DECK).map((ref) => resolveOne(ref, full)),
  );
  return cards.filter((card): card is PostCard => card !== null);
}

/** Forget every resolved post (tests). */
export function clearPostCache(): void {
  cache.clear();
}
