// @vitest-environment happy-dom
import { describe, expect, it } from "vite-plus/test";
import { buildStaticSlideHtml } from "../src/slides/export-html";
import { createUiJsxSplitter } from "../src/slides/fence-splitter";
import { mountStreamingDeck } from "../src/slides/live-deck";
import { formatSlideDeckPrompt, sanitizeHttpsUrl } from "../src/slides/schema";

describe("Phase 2: ingenui × suraido.js single-Deck streaming", () => {
  it("streams content incrementally inside a slide, appends slides without remounting Deck, and preserves viewing position", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const states: Array<{ index: number; total: number; finalized: boolean }> = [];
    const controller = mountStreamingDeck(container, {
      allowedImageHosts: ["images.example.com"],
      onStateChange(st) {
        states.push({ index: st.index, total: st.total, finalized: st.finalized });
      },
    });

    const deckEl = container.querySelector(".deck");
    const stageEl = container.querySelector(".stage");
    expect(deckEl).not.toBeNull();
    expect(stageEl).not.toBeNull();

    // Chunk 1: open Deck and partial Heading inside Slide 1
    controller.write(
      `<Deck title="Async Architecture" theme="olivia"><Slide path="intro"><Heading>Async `,
    );
    expect(container.querySelector("h2")?.textContent).toContain("Async");
    expect(controller.getState().total).toBe(1);
    expect(controller.getState().index).toBe(0);

    // Chunk 2: finish Heading and stream Paragraph into SAME Slide 1
    controller.write(`React</Heading><Paragraph>状態更新と非同期処理を整理する。</Paragraph>`);
    expect(container.querySelector("h2")?.textContent).toContain("Async React");
    expect(container.querySelector("p")?.textContent).toContain("状態更新と非同期処理を整理する。");

    // Chunk 3: close Slide 1 and stream Slide 2 + Slide 3 while viewer stays on Slide 1 (index 0)
    controller.write(
      `</Slide><Slide path="second"><Heading>Transitions</Heading><List><Item>Concurrent</Item><Item>Non-blocking</Item></List></Slide>`,
    );
    controller.write(
      `<Slide path="third"><Heading>Summary</Heading><Stat value="3x" label="faster" /></Slide></Deck>`,
    );
    controller.end();

    // Single Deck DOM identity preserved (no remount!)
    expect(container.querySelector(".deck")).toBe(deckEl);
    expect(container.querySelector(".stage")).toBe(stageEl);

    // Viewer stayed at index 0 while total grew to 3 (Spec §4.1 & §7.1)
    const afterStream = controller.getState();
    expect(afterStream.total).toBe(3);
    expect(afterStream.index).toBe(0);
    expect(afterStream.finalized).toBe(true);
    expect(container.querySelector(".pager")?.textContent).toBe("1 / 3");

    // Navigate to Slide 2 and verify content
    controller.goTo(1);
    expect(controller.getState().index).toBe(1);
    expect(container.querySelector("h2")?.textContent).toBe("Transitions");
    expect(container.querySelectorAll("li").length).toBe(2);

    // New revision replaces content while keeping SAME Deck instance mounted and applying theme tokens
    controller.reset(2);
    controller.write(
      `<Deck title="Revised" theme="dolch"><Slide><Heading>Rev 2 Slide 1</Heading></Slide></Deck>`,
    );
    controller.end();
    expect(container.querySelector(".deck")).toBe(deckEl);
    expect(controller.getState().revision).toBe(2);
    expect(controller.getState().total).toBe(1);
    expect(controller.getState().index).toBe(0);
    expect(container.querySelector("h2")?.textContent).toBe("Rev 2 Slide 1");
    expect(document.documentElement.style.getPropertyValue("--suraido-bg")).toBe("#22252a");

    // Switching to an empty conversation clears previous slides cleanly
    controller.loadSnapshot(0, "", false);
    expect(controller.getState().total).toBe(0);
    expect(container.querySelector("h2")?.textContent).toContain("スライドを生成しています");
    expect(document.documentElement.style.getPropertyValue("--suraido-bg")).toBe("#f3eee8");

    controller.destroy();
    container.remove();
  });

  it("blocks raw HTML, scripts, dangerous URLs, and untrusted image origins while keeping valid content", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);

    const controller = mountStreamingDeck(container, {
      allowedImageHosts: ["cdn.example.com"],
    });

    controller.write(
      `<Deck>` +
        `<Slide>` +
        `<Heading>Security Test</Heading>` +
        `<script>window.__xss = true;</script>` +
        `<iframe src="https://evil.example"></iframe>` +
        `<Image src="javascript:alert(1)" alt="bad-js" />` +
        `<Image src="https://evil.example/leak.png" alt="untrusted-host" />` +
        `<Image src="https://cdn.example.com/ok.png" alt="trusted-img" />` +
        `<Link href="javascript:alert(2)">Bad Link</Link>` +
        `<Link href="https://github.com/github/gh-aw">Safe Link</Link>` +
        `</Slide>` +
        `</Deck>`,
    );
    controller.end();

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("iframe")).toBeNull();
    const imgs = container.querySelectorAll("img");
    expect(imgs.length).toBe(1);
    expect(imgs[0]?.getAttribute("src")).toBe("https://cdn.example.com/ok.png");
    const links = container.querySelectorAll("a");
    expect(links.length).toBe(1);
    expect(links[0]?.getAttribute("href")).toBe("https://github.com/github/gh-aw");
    expect(links[0]?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(controller.getState().errorCount).toBeGreaterThan(0);

    controller.destroy();
    container.remove();
  });

  it("splits ui+jsx fences safely across 1-character chunks and ignores nested fences inside regular code blocks", () => {
    const input = [
      "まず構成を説明します。",
      "",
      "````tsx",
      "```ui+jsx",
      "<NotARealUiBlock />",
      "```",
      "````",
      "",
      "```ui+jsx",
      "<Deck><Slide><Heading>Real Slide</Heading></Slide></Deck>",
      "```",
      "",
      "完了しました。",
    ].join("\n");

    let textOut = "";
    let uiOut = "";
    let uiOpenCount = 0;
    let uiCloseCount = 0;

    const splitter = createUiJsxSplitter({
      onText(t) {
        textOut += t;
      },
      onUiOpen() {
        uiOpenCount += 1;
      },
      onUiDelta(t) {
        uiOut += t;
      },
      onUiClose() {
        uiCloseCount += 1;
      },
    });

    // Feed 1 character at a time to stress fence boundary handling
    for (const ch of input) {
      splitter.write(ch);
    }
    splitter.end();

    expect(uiOpenCount).toBe(1);
    expect(uiCloseCount).toBe(1);
    expect(uiOut.trim()).toBe("<Deck><Slide><Heading>Real Slide</Heading></Slide></Deck>");
    expect(textOut).toContain("まず構成を説明します。");
    expect(textOut).toContain("<NotARealUiBlock />");
    expect(textOut).toContain("完了しました。");
  });

  it("builds escaped static HTML with CSP and deterministic SHA-256 checksum", async () => {
    const jsx = `<Deck title='Test <script>alert(1)</script>'><Slide><Heading>Hello & "World"</Heading><Paragraph>Safe body</Paragraph><script>evil()</script></Slide></Deck>`;
    const built = await buildStaticSlideHtml(jsx);

    expect(built.slideCount).toBe(1);
    expect(built.checksumSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(built.html).toContain("Content-Security-Policy");
    expect(built.html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(built.html).not.toContain("<script>evil()</script>");
    expect(built.html).toContain("Hello &amp; &quot;World&quot;");

    expect(sanitizeHttpsUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeHttpsUrl("data:text/html,<script>1</script>")).toBeNull();
    expect(sanitizeHttpsUrl("http://example.com")).toBeNull();
    expect(sanitizeHttpsUrl("https://example.com/a.png", ["example.com"])).toBe(
      "https://example.com/a.png",
    );
    expect(formatSlideDeckPrompt()).toContain("Deck");
  });
});
