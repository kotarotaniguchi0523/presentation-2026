// @vitest-environment happy-dom
import { createHash } from "node:crypto";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vite-plus/test";
import { buildStaticSlideHtml, type ExportViewer } from "../src/slides/export-html";

/** A stand-in for the built viewer that records what it was handed and what it can see. */
const VIEWER: ExportViewer = {
  js: 'globalThis.seen = "</script><!--x" + "</SCRIPT>\0";',
  css: '.deck::after { content: "</style><b>"; } .x::after { content: "</STYLE>"; }',
};

function parse(html: string): Document {
  return new DOMParser().parseFromString(html, "text/html");
}

function viewerScript(doc: Document): HTMLScriptElement {
  const scripts = [...doc.querySelectorAll("script")].filter((s) => !s.type);
  expect(scripts).toHaveLength(1);
  return scripts[0]!;
}

function embeddedData(doc: Document): unknown {
  const data = [...doc.querySelectorAll('script[type="application/json"]')];
  expect(data).toHaveLength(1);
  return JSON.parse(data[0]!.textContent);
}

describe("static HTML export", () => {
  it("hands the viewer the JSX untouched, without letting it out of its data block", async () => {
    const jsx = `<Deck title="T"><Slide><Paragraph>a</script><script>evil()</script><!-- \u2028\u2029 &amp; b</Paragraph></Slide></Deck>`;
    const built = await buildStaticSlideHtml(jsx, VIEWER, {
      allowedImageHosts: ["images.example.com"],
    });
    const doc = parse(built.html);

    expect(embeddedData(doc)).toEqual({ jsx, allowedImageHosts: ["images.example.com"] });
    expect(doc.body.children).toHaveLength(3);
    expect(doc.getElementById("root")).not.toBeNull();
    // Pasted into JS source, the file's text would still be one valid program.
    expect(built.html).not.toMatch(/[\u2028\u2029]/);
  });

  it("inlines the viewer so it runs as written and alone, pinned by the policy", async () => {
    const built = await buildStaticSlideHtml("<Deck><Slide /></Deck>", VIEWER);
    const doc = parse(built.html);
    const script = viewerScript(doc).textContent;

    const sandbox: { seen?: string } = {};
    runInNewContext(script, sandbox);
    expect(sandbox.seen).toBe("</script><!--x</SCRIPT>\0");
    // The parser would turn a NUL into U+FFFD, and the browser would hash other text.
    expect(built.html).not.toContain("\0");

    const hash = createHash("sha256").update(script).digest("base64");
    const policy = doc
      .querySelector('meta[http-equiv="Content-Security-Policy"]')
      ?.getAttribute("content");
    expect(policy).toBe(built.contentSecurityPolicy);
    expect(policy).toBe(
      `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src https:; base-uri 'none'; form-action 'none'`,
    );

    const styles = doc.querySelectorAll("style");
    expect(styles).toHaveLength(1);
    expect(styles[0]!.textContent).toBe(
      '.deck::after { content: "\\3c /style><b>"; } .x::after { content: "\\3c /STYLE>"; }',
    );
    expect(doc.head.querySelectorAll("b")).toHaveLength(0);
  });

  it("names the file after the deck and counts its slides", async () => {
    const built = await buildStaticSlideHtml(
      `<Deck title="Q&amp;amp;A </title><script>x()</script>" theme="dolch"><Slide><Heading>1</Heading></Slide><Slide><Heading>2</Heading></Slide></Deck>`,
      VIEWER,
    );
    const doc = parse(built.html);
    expect(doc.title).toBe("Q&amp;A </title><script>x()</script>");
    expect(doc.querySelectorAll("script")).toHaveLength(2);
    expect(built).toMatchObject({
      title: "Q&amp;A </title><script>x()</script>",
      slideCount: 2,
      theme: "dolch",
      errors: [],
    });

    const untitled = await buildStaticSlideHtml("<Slide><Heading>1</Heading></Slide>", VIEWER);
    expect(untitled).toMatchObject({ title: "Generated Presentation", slideCount: 1 });
    expect(parse(untitled.html).title).toBe("Generated Presentation");
  });

  it("reports JSX the schema rejects", async () => {
    const built = await buildStaticSlideHtml("<Deck><Slide><Bogus /></Slide></Deck>", VIEWER);
    expect(built.errors).toEqual(["unknown-component: Unknown component <Bogus>"]);
  });

  it("checksums exactly the file it produced, the same way every time", async () => {
    const jsx = "<Deck><Slide><Heading>Same</Heading></Slide></Deck>";
    const a = await buildStaticSlideHtml(jsx, VIEWER);
    const b = await buildStaticSlideHtml(jsx, VIEWER);
    expect(a.checksumSha256).toBe(createHash("sha256").update(a.html).digest("hex"));
    expect(b).toEqual(a);
    const other = await buildStaticSlideHtml(jsx.replace("Same", "Other"), VIEWER);
    expect(other.checksumSha256).not.toBe(a.checksumSha256);
  });

  it("is read by the viewer, which draws the deck with suraido.js", async () => {
    const built = await buildStaticSlideHtml(
      '<Deck title="T"><Slide><Heading>First</Heading></Slide><Slide><Heading>Second</Heading></Slide></Deck>',
      VIEWER,
    );
    document.body.innerHTML = parse(built.html).body.innerHTML;
    await import("../src/slides/export-viewer");

    expect(document.querySelector(".deck .pager")?.textContent).toBe("1 / 2");
    expect(document.querySelector(".deck .stage h2")?.textContent).toBe("First");
  });
});
