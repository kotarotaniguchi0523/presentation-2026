import { MAX_POSTS_PER_DECK, parsePostUrl, type PostCard, type PostRef } from "../slides/post";

/** How long a post whose request failed (network, Worker) waits before it is asked again. */
const RETRY_AFTER_MS = 15_000;

export interface PostCardFeed {
  /** The posts the drawn deck names now (from the preview frame); new ones are asked for. */
  update(urls: readonly string[]): void;
  /** Hand the cards for the current deck over again (a reloaded preview frame). */
  replay(): void;
  /** Stop retrying (the page is going away). */
  dispose(): void;
}

/**
 * Keeps the preview supplied with cards for the X posts its deck names. The preview frame cannot
 * reach the network (`connect-src 'none'`), so the page asks the Worker and passes the text on.
 * A post X would not give (deleted, private) is not asked for again. One the request failed on, or
 * X failed on, is asked again after RETRY_AFTER_MS while the deck still names it, whether or not
 * the deck changes meanwhile.
 */
export function createPostCardFeed(
  resolve: (urls: string[]) => Promise<{ posts: PostCard[]; retry: string[] }>,
  push: (cards: PostCard[]) => void,
): PostCardFeed {
  const known = new Map<string, PostCard>();
  /** Asked and answered (with or without a card), or still being asked. */
  const settled = new Set<string>();
  let current: PostRef[] = [];
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const publish = () => {
    if (!disposed) push(current.flatMap((ref) => known.get(ref.id) ?? []));
  };

  const retryLater = (ids: readonly string[]) => {
    for (const id of ids) settled.delete(id);
    if (disposed || ids.length === 0) return;
    retryTimer ??= setTimeout(() => {
      retryTimer = null;
      askDue();
    }, RETRY_AFTER_MS);
  };

  const askDue = () => {
    if (disposed) return;
    const due = current.filter((ref) => !settled.has(ref.id));
    if (due.length === 0) return;
    for (const ref of due) settled.add(ref.id);
    resolve(due.map((ref) => ref.url)).then(
      ({ posts, retry }) => {
        for (const card of posts) known.set(card.id, card);
        publish();
        // X itself failed on these (unreachable, 429, 5xx); a deleted or private post is not here.
        retryLater(retry.filter((id) => due.some((ref) => ref.id === id)));
      },
      () => retryLater(due.map((ref) => ref.id)),
    );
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
      if (current.length === 0 && retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      // While a retry is pending, a changed deck waits for it rather than hammering a failing Worker.
      if (retryTimer === null) askDue();
    },
    replay: publish,
    dispose() {
      disposed = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
    },
  };
}
