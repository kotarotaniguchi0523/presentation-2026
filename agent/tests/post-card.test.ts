// @vitest-environment happy-dom
import * as v from "valibot";
import { describe, expect, it } from "vite-plus/test";
import { PREVIEW_CHANNEL, PreviewHostMessageSchema } from "../src/protocol";
import { buildStaticSlideHtml } from "../src/slides/export-html";
import { mountStreamingDeck } from "../src/slides/live-deck";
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
    const withPosts = await buildStaticSlideHtml(jsx, viewer, { posts: [CARD] });
    const data = new DOMParser()
      .parseFromString(withPosts.html, "text/html")
      .querySelector('script[type="application/json"]')?.textContent;
    expect(JSON.parse(data ?? "null")).toEqual({ jsx, posts: [CARD] });
    // The card's own "<script>" cannot end the data block.
    expect(withPosts.html).not.toContain("<script>alert");

    const without = await buildStaticSlideHtml(jsx, viewer, { posts: [] });
    expect(without.html).not.toContain('"posts"');
  });
});
