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

/**
 * The body as text if it is at most `maxBytes` bytes on the wire (after content decoding), read
 * as a stream and abandoned as soon as it is over, so a large answer is never held whole.
 */
async function readCapped(res: Response, maxBytes: number): Promise<string | null> {
  if (Number(res.headers.get("content-length") ?? "0") > maxBytes) {
    await res.body?.cancel();
    return null;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** A card; "gone" for a post X will not give (deleted, private, malformed); "retry" for X failing. */
type Outcome = PostCard | "gone" | "retry";

async function fetchCard(ref: PostRef, deps: Required<PostResolverDeps>): Promise<Outcome> {
  const query = new URLSearchParams({
    url: ref.url,
    omit_script: "1",
    dnt: "true",
    hide_thread: "1",
    hide_media: "1",
  });
  let body: string | null;
  try {
    const res = await deps.fetch(`${OEMBED_ENDPOINT}?${query}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(OEMBED_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return res.status === 429 || res.status >= 500 ? "retry" : "gone";
    }
    body = await readCapped(res, MAX_OEMBED_BYTES);
  } catch {
    // Unreachable, timed out, or cut off mid-answer.
    return "retry";
  }
  if (body === null) return "gone";

  try {
    const parsed = v.safeParse(OembedSchema, JSON.parse(body));
    if (!parsed.success) return "gone";
    const markup = await deps.readMarkup(parsed.output.html);
    if (!markup.text) return "gone";
    return {
      id: ref.id,
      authorName: clip(parsed.output.author_name.trim() || ref.handle, 100),
      authorHandle: handleFrom(parsed.output.author_url, ref.handle),
      text: clip(markup.text, MAX_TEXT_LENGTH),
      date: clip(markup.date, 40),
    };
  } catch {
    return "gone";
  }
}

async function resolveOne(ref: PostRef, deps: Required<PostResolverDeps>): Promise<Outcome> {
  const hit = cache.get(ref.id);
  if (hit && hit.expires > deps.now()) return hit.card;
  const outcome = await fetchCard(ref, deps);
  if (typeof outcome === "string") return outcome;
  cache.delete(ref.id);
  cache.set(ref.id, { card: outcome, expires: deps.now() + CACHE_TTL_MS });
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return outcome;
}

export interface ResolvedPosts {
  cards: PostCard[];
  /** Posts X failed to answer for (unreachable, 429, 5xx): worth asking again later. */
  retry: string[];
}

/**
 * Cards for the posts a deck names, through X's public oEmbed (no key). A post that cannot be
 * read is left out, and the deck shows its link alone; one X failed on is also listed in `retry`.
 */
export async function resolvePostCards(
  refs: readonly PostRef[],
  deps: PostResolverDeps = {},
): Promise<ResolvedPosts> {
  const full: Required<PostResolverDeps> = {
    fetch: deps.fetch ?? ((input, init) => fetch(input, init)),
    readMarkup: deps.readMarkup ?? readPostMarkup,
    now: deps.now ?? Date.now,
  };
  const wanted = refs.slice(0, MAX_POSTS_PER_DECK);
  const outcomes = await Promise.all(
    wanted.map(async (ref) => ({ id: ref.id, outcome: await resolveOne(ref, full) })),
  );
  const resolved: ResolvedPosts = { cards: [], retry: [] };
  for (const { id, outcome } of outcomes) {
    if (outcome === "retry") resolved.retry.push(id);
    else if (outcome !== "gone") resolved.cards.push(outcome);
  }
  return resolved;
}

/** Forget every resolved post (tests). */
export function clearPostCache(): void {
  cache.clear();
}
