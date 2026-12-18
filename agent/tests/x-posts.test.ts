import * as v from "valibot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createParser } from "@ingenui/incremental-jsx-parser/core";
import { collectPostRefs, extractDeckFromAst } from "../src/slides/adapter";
import {
  MAX_POSTS_PER_DECK,
  parsePostUrl,
  PostCardListSchema,
  type PostCard,
} from "../src/slides/post";
import { createPostCardFeed } from "../src/ui/post-cards";
import { buildHtmlExport } from "../src/worker/export-viewer";
import { clearPostCache, resolvePostCards } from "../src/worker/x-posts";
import { createSlideSchemaChecks } from "../src/slides/schema";
import { createWorkerHarness, exportViewerAssets } from "./helpers/worker";

/** The posts a deck names, read the way the preview and the export read them. */
function postIdsOf(jsx: string): string[] {
  const parser = createParser({ mismatchedTag: "autoclose", checks: createSlideSchemaChecks() });
  parser.write(jsx);
  return collectPostRefs(extractDeckFromAst(parser.getTree()).slides).map((ref) => ref.id);
}

// workerd's HTMLRewriter is not in Node; the real one is exercised against workerd separately.
// Here the reader pulls the paragraph out with a regex, which is enough to follow the plumbing.
vi.mock("../src/worker/post-markup", () => ({
  async readPostMarkup(html: string) {
    const text = /<p[^>]*>([\s\S]*?)<\/p>/.exec(html)?.[1]?.replace(/<[^>]+>/g, "") ?? "";
    const date = /<a[^>]*>([^<]*)<\/a><\/blockquote>/.exec(html)?.[1] ?? "";
    return { text, date };
  },
}));

const POST = "https://x.com/Interior/status/507185938620219395";

function oembed(overrides: Record<string, unknown> = {}) {
  return {
    url: POST,
    author_name: "U.S. Department of the Interior",
    author_url: "https://x.com/Interior",
    html: '<blockquote class="twitter-tweet"><p lang="en" dir="ltr">Happy 50th anniversary to the <a href="https://x.com/hashtag/Wilderness">#Wilderness</a> Act!</p>&mdash; U.S. Department of the Interior (@Interior) <a href="https://x.com/Interior/status/507185938620219395">September 3, 2014</a></blockquote>',
    type: "rich",
    provider_name: "X",
    version: "1.0",
    ...overrides,
  };
}

/** A fetch that answers X's oEmbed with `reply(postUrl)` and records the URLs it was asked for. */
function fakeOembed(reply: (postUrl: string) => Response | Promise<Response>) {
  const requested: URL[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input : input.url,
    );
    requested.push(url);
    return reply(url.searchParams.get("url") ?? "");
  };
  return { fetch, requested };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => clearPostCache());
afterEach(() => vi.unstubAllGlobals());

describe("X post URLs", () => {
  it("takes a post on x.com or twitter.com and names it on x.com", () => {
    for (const raw of [
      POST,
      "https://twitter.com/Interior/status/507185938620219395",
      "https://www.twitter.com/Interior/status/507185938620219395?s=20",
      "https://mobile.x.com/Interior/statuses/507185938620219395/",
      `  ${POST}#frag `,
    ]) {
      expect(parsePostUrl(raw)).toEqual({
        id: "507185938620219395",
        handle: "Interior",
        url: POST,
      });
    }
  });

  it("refuses anything that is not a post on X", () => {
    for (const raw of [
      "http://x.com/Interior/status/507185938620219395",
      "https://x.com.evil.example/Interior/status/1",
      "https://evil.example/x.com/Interior/status/1",
      "https://x.com/Interior",
      "https://x.com/Interior/status/1/photo/1",
      "https://someone@x.com/Interior/status/1",
      "https://x.com/i/web/status/1",
      "javascript:alert(1)//x.com/a/status/1",
      42,
      undefined,
    ]) {
      expect(parsePostUrl(raw)).toBeNull();
    }
  });

  it("finds each post a deck's slides name once, as the parser reads them", () => {
    const jsx = [
      `<Deck><Slide>`,
      `<Post url = "${POST}" />`,
      `<Post url={"https://twitter.com/Interior/status/507185938620219395"} />`,
      `<Comparison><Column><Post url='https://x.com/b/status/2' /></Column></Comparison>`,
      `<Code>{"<Post url='https://x.com/c/status/3' />"}</Code>`,
      `<Code><Post url="https://x.com/c/status/31" /></Code>`,
      `<Stat value="1"><Post url="https://x.com/c/status/32" /></Stat>`,
      `<Image src="https://x.com/i.png"><Post url="https://x.com/c/status/33" /></Image>`,
      `<Table><Post url="https://x.com/c/status/34" /><Row><Cell><Post url="https://x.com/c/status/35" /></Cell></Row></Table>`,
      `<Table><><Row><Cell><Post url="https://x.com/c/status/36" /></Cell></Row></></Table>`,
      `<Paragraph><><Post url="https://x.com/c/status/37" /></></Paragraph>`,
      `<Link href="https://x.com/d/status/4">not a Post</Link>`,
      `<Post url="https://x.com/e/status/5`,
    ].join("\n");
    expect(postIdsOf(jsx)).toEqual(["507185938620219395", "2", "35", "37"]);

    const many = Array.from(
      { length: 20 },
      (_, i) => `<Post url="https://x.com/a/status/${i + 1}" />`,
    );
    expect(postIdsOf(`<Deck><Slide>${many.join("")}</Slide></Deck>`)).toHaveLength(
      MAX_POSTS_PER_DECK,
    );
  });
});

describe("reading posts through X's oEmbed", () => {
  it("asks publish.x.com for the post without script or tracking, and keeps the text alone", async () => {
    const { fetch, requested } = fakeOembed(() => Response.json(oembed()));
    const { cards, retry } = await resolvePostCards([parsePostUrl(POST)!], { fetch });
    expect(retry).toEqual([]);

    expect(requested).toHaveLength(1);
    expect(requested[0]!.origin + requested[0]!.pathname).toBe("https://publish.x.com/oembed");
    expect(Object.fromEntries(requested[0]!.searchParams)).toEqual({
      url: POST,
      omit_script: "1",
      dnt: "true",
      hide_thread: "1",
      hide_media: "1",
    });
    expect(cards).toEqual([
      {
        id: "507185938620219395",
        authorName: "U.S. Department of the Interior",
        authorHandle: "Interior",
        text: "Happy 50th anniversary to the #Wilderness Act!",
        date: "September 3, 2014",
      },
    ]);
    expect(v.is(PostCardListSchema, cards)).toBe(true);
  });

  it("leaves out a post X will not give, and marks the ones X failed on for a retry", async () => {
    const { fetch } = fakeOembed((url) => {
      if (url.endsWith("/1")) return new Response("Not Found", { status: 404 });
      if (url.endsWith("/2")) return new Response("{not json");
      if (url.endsWith("/3")) return Response.json({ html: 1 });
      if (url.endsWith("/4")) return Response.json(oembed({ html: "<blockquote></blockquote>" }));
      if (url.endsWith("/5")) return new Response("x".repeat(70 * 1024));
      if (url.endsWith("/6")) throw new TypeError("network down");
      if (url.endsWith("/7")) return new Response("busy", { status: 503 });
      if (url.endsWith("/8")) return new Response("slow down", { status: 429 });
      if (url.endsWith("/9")) {
        // Cut off mid-answer.
        const broken = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"author_name":'));
            controller.error(new TypeError("connection reset"));
          },
        });
        return new Response(broken);
      }
      return Response.json(oembed());
    });
    const ids = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"];
    const refs = ids.map((id) => parsePostUrl(`https://x.com/a/status/${id}`)!);
    const { cards, retry } = await resolvePostCards(refs, { fetch });
    expect(cards.map((card) => card.id)).toEqual(["10"]);
    expect(retry).toEqual(["6", "7", "8", "9"]);

    // A failure is not remembered: the next ask goes to X again.
    const again = await resolvePostCards([refs[6]!], { fetch });
    expect(again.retry).toEqual(["7"]);
  });

  it("stops reading an answer once it is over 64 KiB, counted in bytes", async () => {
    const { fetch } = fakeOembed((url) => {
      // 22,000 three-byte characters: under 64K UTF-16 units, over 64 KiB of UTF-8.
      const big = JSON.stringify(oembed({ author_name: "あ".repeat(22_000) }));
      if (url.endsWith("/1")) return new Response(big);
      if (url.endsWith("/2")) {
        // A stream that would never end: it must be cancelled, not read to the end.
        const endless = new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls++;
            controller.enqueue(new Uint8Array(4096));
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(endless);
      }
      return Response.json(oembed());
    });
    let pulls = 0;
    let cancelled = false;
    const refs = ["1", "2", "3"].map((id) => parsePostUrl(`https://x.com/a/status/${id}`)!);
    const { cards, retry } = await resolvePostCards(refs, { fetch });
    expect(cards.map((card) => card.id)).toEqual(["3"]);
    expect(retry).toEqual([]);
    expect(cancelled).toBe(true);
    // 64 KiB is 16 chunks of 4 KiB; the stream may be a few pulls ahead of the reader.
    expect(pulls).toBeLessThan(24);
  });

  it("names the author from the profile URL only when it is X's, and fits the card's limits", async () => {
    const long = "長".repeat(1300) + "👍🏽";
    const { fetch } = fakeOembed(() =>
      Response.json(
        oembed({
          author_url: "https://evil.example/someone-else",
          author_name: "N".repeat(300),
          html: `<blockquote><p>${long}</p></blockquote>`,
        }),
      ),
    );
    const {
      cards: [card],
    } = await resolvePostCards([parsePostUrl("https://x.com/Named/status/9")!], { fetch });
    expect(card!.authorHandle).toBe("Named");
    expect(card!.authorName).toHaveLength(100);
    expect(card!.text.length).toBeLessThanOrEqual(1200);
    expect(card!.text.endsWith("…")).toBe(true);
    expect(v.is(PostCardListSchema, [card])).toBe(true);
  });

  it("reads a post once per hour per isolate", async () => {
    let now = 1_000;
    const { fetch, requested } = fakeOembed(() => Response.json(oembed()));
    const ref = parsePostUrl(POST)!;
    await resolvePostCards([ref], { fetch, now: () => now });
    await resolvePostCards([ref], { fetch, now: () => now });
    expect(requested).toHaveLength(1);
    now += 60 * 60 * 1000 + 1;
    await resolvePostCards([ref], { fetch, now: () => now });
    expect(requested).toHaveLength(2);
  });
});

describe("posts.resolve over oRPC", () => {
  it("answers a signed-in user with cards, and refuses URLs that are not X posts", async () => {
    const { fetch } = fakeOembed(() => Response.json(oembed()));
    vi.stubGlobal("fetch", fetch);
    const h = await createWorkerHarness();

    await expect(h.client.posts.resolve({ urls: [POST] })).resolves.toEqual({
      posts: [expect.objectContaining({ id: "507185938620219395", authorHandle: "Interior" })],
      retry: [],
    });
    await expect(
      h.client.posts.resolve({ urls: ["https://evil.example/a/status/1"] }),
    ).rejects.toThrow();
    await expect(
      h.client.posts.resolve({
        urls: Array.from(
          { length: MAX_POSTS_PER_DECK + 1 },
          (_, i) => `https://x.com/a/status/${i}`,
        ),
      }),
    ).rejects.toThrow();
    await expect(h.anonymousClient.posts.resolve({ urls: [POST] })).rejects.toThrow();
  });
});

describe("HTML export", () => {
  it("carries the posts' text in the file, so it never reaches X when opened", async () => {
    const { fetch } = fakeOembed(() => Response.json(oembed()));
    vi.stubGlobal("fetch", fetch);
    const { assets } = exportViewerAssets();
    const h = await createWorkerHarness({ env: { ASSETS: assets } });
    const built = await buildHtmlExport(
      h.env,
      "https://agent.example.workers.dev/api/conversations/12/export/html",
      `<Deck title="T"><Slide><Post url="${POST}" /></Slide></Deck>`,
    );
    expect(built.html).toContain('"authorHandle":"Interior"');
    expect(built.html).toContain("Happy 50th anniversary to the #Wilderness Act!");
    expect(built.html).not.toContain("platform.x.com");
    expect(built.contentSecurityPolicy).toContain("default-src 'none'");
  });
});

describe("the conversation page's post feed", () => {
  const card = (id: string): PostCard => ({
    id,
    authorName: "A",
    authorHandle: "a",
    text: `post ${id}`,
    date: "",
  });

  const A = "https://x.com/a/status/1";
  const B = "https://twitter.com/b/status/2";

  it("asks for each new post once and hands the preview the current deck's cards", async () => {
    const asked: string[][] = [];
    const pushed: string[][] = [];
    const feed = createPostCardFeed(
      async (urls) => {
        asked.push(urls);
        return { posts: urls.map((url) => card(parsePostUrl(url)!.id)), retry: [] };
      },
      (cards) => pushed.push(cards.map((c) => c.id)),
    );

    feed.update([A]);
    await settle();
    feed.update([A, B, "https://evil.example/a/status/3"]);
    await settle();
    feed.update([B]);
    feed.replay();

    expect(asked).toEqual([[A], ["https://x.com/b/status/2"]]);
    expect(pushed).toEqual([[], ["1"], ["1"], ["1", "2"], ["2"], ["2"]]);
  });

  it("asks again after a failed request, even when the deck does not change", async () => {
    vi.useFakeTimers();
    try {
      let fail = true;
      const asked: string[][] = [];
      const pushed: string[][] = [];
      const feed = createPostCardFeed(
        async (urls) => {
          asked.push(urls);
          if (fail) throw new Error("offline");
          return { posts: [card("1")], retry: [] };
        },
        (cards) => pushed.push(cards.map((c) => c.id)),
      );
      feed.update([A]);
      await vi.advanceTimersByTimeAsync(0);
      // While the retry waits, the deck reporting again does not ask again.
      feed.update([A]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(asked).toHaveLength(1);

      fail = false;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(asked).toEqual([[A], [A]]);
      expect(pushed.at(-1)).toEqual(["1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks again for a post X failed on, but not for one X will not give", async () => {
    vi.useFakeTimers();
    try {
      const asked: string[][] = [];
      const feed = createPostCardFeed(
        async (urls) => {
          asked.push(urls);
          // Post 1: X answered 503 (retry). Post 2: deleted (left out, not in retry).
          return { posts: [], retry: urls.some((u) => u.endsWith("/1")) ? ["1"] : [] };
        },
        () => {},
      );
      feed.update([A, B]);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(asked).toEqual([[A, "https://x.com/b/status/2"], [A]]);

      // A deck that no longer names any post stops the retries.
      feed.update([]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(asked).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never holds a new post back behind an old one's retry", async () => {
    vi.useFakeTimers();
    try {
      const asked: string[][] = [];
      let failA!: () => void;
      const feed = createPostCardFeed(
        (urls) => {
          asked.push(urls);
          if (urls.includes(A)) {
            return new Promise((_, reject) => {
              failA = () => reject(new Error("offline"));
            });
          }
          return Promise.resolve({ posts: [], retry: [] });
        },
        () => {},
      );
      feed.update([A]);
      feed.update([]); // the deck is reset while A is still being asked
      failA();
      await vi.advanceTimersByTimeAsync(0);
      feed.update([B]);
      expect(asked).toEqual([[A], ["https://x.com/b/status/2"]]);

      // A comes back after its own wait, not before.
      feed.update([A, B]);
      expect(asked).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(asked).toEqual([[A], ["https://x.com/b/status/2"], [A]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops retrying once the page is gone", async () => {
    vi.useFakeTimers();
    try {
      const asked: string[][] = [];
      const feed = createPostCardFeed(
        async (urls) => {
          asked.push(urls);
          throw new Error("offline");
        },
        () => {},
      );
      feed.update([A]);
      await vi.advanceTimersByTimeAsync(0);
      feed.dispose();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(asked).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
