import { MAX_POSTS_PER_DECK, parsePostUrl, type PostCard, type PostRef } from "../slides/post";

/** How long a post whose request failed (network, Worker, or X itself) waits before it is asked again. */
const RETRY_AFTER_MS = 15_000;

export interface PostCardFeed {
  /** The posts the drawn deck names now (from the preview frame); new ones are asked for. */
  update(urls: readonly string[]): void;
  /** Hand the cards for the current deck over again (a reloaded preview frame). */
  replay(): void;
  /** Stop asking (the page is going away). */
  dispose(): void;
}

/**
 * Keeps a preview supplied with cards for the X posts its deck names. The preview frame cannot
 * reach the network (`connect-src 'none'`), so the page asks the Worker and passes the text on.
 *
 * A post is asked for as soon as the deck names it. One X will not give (deleted, private) is not
 * asked for again. One whose request failed, or that X failed on, waits RETRY_AFTER_MS of its own
 * and is then asked again if the deck still names it; that wait never holds up any other post.
 */
export function createPostCardFeed(
  resolve: (urls: string[]) => Promise<{ posts: PostCard[]; retry: string[] }>,
  push: (cards: PostCard[]) => void,
): PostCardFeed {
  const known = new Map<string, PostCard>();
  /** Answered (with or without a card), or being asked now. */
  const settled = new Set<string>();
  /** When a failed post may be asked again. */
  const retryAt = new Map<string, number>();
  let current: PostRef[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const publish = () => {
    if (!disposed) push(current.flatMap((ref) => known.get(ref.id) ?? []));
  };

  /** Wake for the earliest retry among the posts the deck still names, if any. */
  const schedule = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (disposed) return;
    const waits = current.flatMap((ref) => retryAt.get(ref.id) ?? []);
    if (waits.length === 0) return;
    timer = setTimeout(
      () => {
        timer = null;
        askDue();
      },
      Math.max(0, Math.min(...waits) - Date.now()),
    );
  };

  const failed = (ids: readonly string[]) => {
    const at = Date.now() + RETRY_AFTER_MS;
    for (const id of ids) {
      settled.delete(id);
      retryAt.set(id, at);
    }
    schedule();
  };

  const askDue = () => {
    if (disposed) return;
    const now = Date.now();
    const due = current.filter((ref) => !settled.has(ref.id) && (retryAt.get(ref.id) ?? 0) <= now);
    if (due.length > 0) {
      for (const ref of due) {
        settled.add(ref.id);
        retryAt.delete(ref.id);
      }
      resolve(due.map((ref) => ref.url)).then(
        ({ posts, retry }) => {
          for (const card of posts) known.set(card.id, card);
          publish();
          // X itself failed on these (unreachable, 429, 5xx); a deleted or private post is not here.
          failed(retry.filter((id) => due.some((ref) => ref.id === id)));
        },
        () => failed(due.map((ref) => ref.id)),
      );
    }
    schedule();
  };

  return {
    update(urls) {
      const refs = new Map<string, PostRef>();
      for (const url of urls.slice(0, MAX_POSTS_PER_DECK)) {
        const ref = parsePostUrl(url);
        if (ref) refs.set(ref.id, ref);
      }
      current = [...refs.values()];
      publish();
      askDue();
    },
    replay: publish,
    dispose() {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}
