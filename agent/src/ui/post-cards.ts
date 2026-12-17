import { findPostRefs, type PostCard, type PostRef } from "../slides/post";

export interface PostCardFeed {
  /** Look at the deck's JSX again; posts it names for the first time are asked for. */
  update(jsx: string): void;
  /** Hand the cards for the current deck over again (a reloaded preview frame). */
  replay(): void;
}

/**
 * Keeps the preview supplied with cards for the X posts its deck names. The preview frame cannot
 * reach the network (`connect-src 'none'`), so the page asks the Worker and passes the text on.
 * A post X would not give is asked for once; a failed request is asked again on the next change.
 */
export function createPostCardFeed(
  resolve: (urls: string[]) => Promise<PostCard[]>,
  push: (cards: PostCard[]) => void,
): PostCardFeed {
  const known = new Map<string, PostCard>();
  const asked = new Set<string>();
  let current: PostRef[] = [];
  let currentKey = "";

  const publish = () => {
    push(current.flatMap((ref) => known.get(ref.id) ?? []));
  };

  return {
    update(jsx) {
      const refs = findPostRefs(jsx);
      const key = refs.map((ref) => ref.id).join(",");
      if (key === currentKey) return;
      current = refs;
      currentKey = key;
      publish();

      const missing = refs.filter((ref) => !asked.has(ref.id));
      if (missing.length === 0) return;
      for (const ref of missing) asked.add(ref.id);
      resolve(missing.map((ref) => ref.url)).then(
        (cards) => {
          for (const card of cards) known.set(card.id, card);
          publish();
        },
        () => {
          for (const ref of missing) asked.delete(ref.id);
        },
      );
    },
    replay: publish,
  };
}
