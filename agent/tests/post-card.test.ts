// @vitest-environment happy-dom
import * as v from "valibot";
import { createParser } from "@ingenui/incremental-jsx-parser/core";
import { describe, expect, it, vi } from "vite-plus/test";
import { PREVIEW_CHANNEL, PreviewHostMessageSchema } from "../src/protocol";
import { extractDeckFromAst } from "../src/slides/adapter";
import { buildStaticSlideHtml } from "../src/slides/export-html";
import { mountStreamingDeck } from "../src/slides/live-deck";
import { createDeckMeasurer } from "../src/slides/measure-slide";
import type { PostCard } from "../src/slides/post";
import { createSlideSchemaChecks, formatSlideDeckPrompt } from "../src/slides/schema";

const POST = "https://twitter.com/Interior/status/507185938620219395";
const CARD: PostCard = {
  id: "507185938620219395",
  authorName: "U.S. Department of the Interior",
  authorHandle: "Interior",
  text: 'Line one <script>alert("x")</script>\nLine two <img src=x onerror=alert(1)>',
  date: "September 3, 2014",
};

function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  return { container, deck: mountStreamingDeck(container) };
}

describe("<Post> in a deck", () => {
  it("is in the catalog the model is shown and the parser checks against", () => {
    expect(formatSlideDeckPrompt()).toContain("Post");
    expect(createSlideSchemaChecks()).toBeTruthy();
  });

  it("shows where the post lives until its text arrives, then the text as text", () => {
    const { container, deck } = mount();
    deck.loadSnapshot(1, `<Deck><Slide><Post url="${POST}" /></Slide></Deck>`, true);

    const pending = container.querySelector(".genui-post");
    expect(pending?.classList.contains("is-unresolved")).toBe(true);
    expect(pending?.querySelector(".genui-post-author")?.textContent).toBe("@Interior");
    const link = pending?.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://x.com/Interior/status/507185938620219395");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");

    deck.setPosts([CARD]);
    const card = container.querySelector(".genui-post");
    expect(card?.classList.contains("is-unresolved")).toBe(false);
    expect(card?.querySelector(".genui-post-text")?.textContent).toBe(CARD.text);
    expect(card?.querySelector(".genui-post-author")?.textContent).toBe(
      "U.S. Department of the Interior @Interior",
    );
    expect(card?.textContent).toContain("September 3, 2014");
    // Text from X is never markup: nothing it names becomes an element.
    expect(container.querySelector("script, img, iframe")).toBeNull();
  });

  it("tells the host which posts it draws, and opens a post's link through the host", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const wanted: string[][] = [];
    const opened: string[] = [];
    const deck = mountStreamingDeck(container, {
      onPostRefs: (refs) => wanted.push(refs.map((ref) => ref.url)),
      openPost: (url) => opened.push(url),
    });
    deck.write(`<Deck><Slide><Paragraph>a</Paragraph>`);
    deck.write(`<Post url="${POST}" />`);
    deck.write(`<Paragraph>b</Paragraph>`);
    deck.write(`</Slide></Deck>`);
    deck.end();
    expect(wanted).toEqual([["https://x.com/Interior/status/507185938620219395"]]);

    const link = container.querySelector<HTMLAnchorElement>(".genui-post a");
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    link?.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(opened).toEqual(["https://x.com/Interior/status/507185938620219395"]);

    // A new revision names no post until its own <Post> arrives.
    deck.reset(2);
    expect(wanted.at(-1)).toEqual([]);
    deck.loadSnapshot(3, `<Deck><Slide><Post url="${POST}" /></Slide></Deck>`, true);
    expect(wanted.at(-1)).toHaveLength(1);
    deck.loadSnapshot(4, "", false);
    expect(wanted.at(-1)).toEqual([]);
  });

  it("does not draw a post from anywhere but X", () => {
    const { container, deck } = mount();
    deck.loadSnapshot(
      1,
      `<Deck><Slide><Post url="https://evil.example/Interior/status/1" /></Slide></Deck>`,
      true,
    );
    expect(container.querySelector(".genui-post")).toBeNull();
    expect(container.querySelector(".genui-blocked-media")?.textContent).toContain("not an X post");
  });
});

describe("handing posts to the preview frame", () => {
  it("accepts cards that fit, and refuses ones that do not", () => {
    const msg = { channel: PREVIEW_CHANNEL, type: "posts", posts: [CARD] };
    expect(v.is(PreviewHostMessageSchema, msg)).toBe(true);
    for (const bad of [
      { ...CARD, authorHandle: "a/b" },
      { ...CARD, id: "12x" },
      { ...CARD, text: "x".repeat(1201) },
    ]) {
      expect(v.is(PreviewHostMessageSchema, { ...msg, posts: [bad] })).toBe(false);
    }
  });
});

describe("HTML export with posts", () => {
  it("embeds the cards as data only when the deck has some", async () => {
    const viewer = { js: "", css: "" };
    const jsx = `<Deck><Slide><Post url="${POST}" /></Slide></Deck>`;
    const asked: string[][] = [];
    const withPosts = await buildStaticSlideHtml(jsx, viewer, {
      async resolvePosts(refs) {
        asked.push(refs.map((ref) => ref.url));
        return [CARD];
      },
    });
    expect(asked).toEqual([["https://x.com/Interior/status/507185938620219395"]]);
    const data = new DOMParser()
      .parseFromString(withPosts.html, "text/html")
      .querySelector('script[type="application/json"]')?.textContent;
    expect(JSON.parse(data ?? "null")).toEqual({ jsx, posts: [CARD] });
    // The card's own "<script>" cannot end the data block.
    expect(withPosts.html).not.toContain("<script>alert");

    const without = await buildStaticSlideHtml(jsx, viewer, { resolvePosts: async () => [] });
    expect(without.html).not.toContain('"posts"');
    const noPosts = await buildStaticSlideHtml("<Deck><Slide /></Deck>", viewer, {
      resolvePosts: async () => {
        throw new Error("not asked when the deck names no post");
      },
    });
    expect(noPosts.html).not.toContain('"posts"');
  });
});

describe("layout measurement with posts", () => {
  it("draws every slide again once the posts' text arrives", async () => {
    vi.useFakeTimers();
    try {
      const measurer = createDeckMeasurer(() => {});
      const parser = createParser({
        mismatchedTag: "autoclose",
        checks: createSlideSchemaChecks(),
      });
      parser.write(`<Deck><Slide><Post url="${POST}" /></Slide></Deck>`);
      parser.end();
      measurer.update(extractDeckFromAst(parser.getTree()).slides);
      await vi.advanceTimersByTimeAsync(300);
      const hidden = () => document.querySelector(".genui-measure .genui-post-text")?.textContent;
      expect(hidden()).toBe("X の投稿");

      measurer.setPosts([CARD]);
      await vi.advanceTimersByTimeAsync(300);
      expect(hidden()).toBe(CARD.text);
      measurer.destroy();
    } finally {
      vi.useRealTimers();
    }
  });
});
