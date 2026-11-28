import {
  createParser,
  UNSUPPORTED_EXPRESSION,
  type ElementNode,
  type Node,
} from "@ingenui/incremental-jsx-parser/core";
import { extractDeckFromAst, type AdapterOptions } from "./adapter";
import * as v from "valibot";
import {
  createSlideSchemaChecks,
  GridRatioSchema,
  sanitizeHttpsUrl,
  type AllowedTheme,
} from "./schema";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function extractText(nodes: readonly Node[]): string {
  let out = "";
  for (const n of nodes) {
    if (n.kind === "text") out += n.value;
    else if (
      n.kind === "expression" &&
      n.value !== UNSUPPORTED_EXPRESSION &&
      (typeof n.value === "string" || typeof n.value === "number")
    ) {
      out += String(n.value);
    } else if (n.kind === "element" || n.kind === "fragment") {
      out += extractText(n.children);
    }
  }
  return out;
}

function nodeToStaticHtml(node: Node, opts: AdapterOptions): string {
  switch (node.kind) {
    case "text":
      return escapeHtml(node.value);
    case "expression":
      if (
        node.value !== UNSUPPORTED_EXPRESSION &&
        (typeof node.value === "string" || typeof node.value === "number")
      ) {
        return escapeHtml(String(node.value));
      }
      return "";
    case "variable":
    case "pending":
      return "";
    case "fragment":
      return node.children.map((c) => nodeToStaticHtml(c, opts)).join("");
    case "element":
      return elementToStaticHtml(node, opts);
  }
}

function elementToStaticHtml(node: ElementNode, opts: AdapterOptions): string {
  const inner = node.children.map((c) => nodeToStaticHtml(c, opts)).join("");

  switch (node.tag) {
    case "Heading": {
      const tag = node.props.level === 1 ? "h1" : "h2";
      return `<${tag}>${inner}</${tag}>`;
    }
    case "Subheading":
      return `<h3>${inner}</h3>`;
    case "Lead":
      return `<p class="suraido-lead">${inner}</p>`;
    case "Paragraph":
      return `<p>${inner}</p>`;
    case "Aside":
      return `<p class="suraido-aside">${inner}</p>`;
    case "List": {
      const tag = node.props.ordered === true ? "ol" : "ul";
      return `<${tag}>${inner}</${tag}>`;
    }
    case "Item":
      return `<li>${inner}</li>`;
    case "Step":
      return `<div class="step-static">${inner}</div>`;
    case "Code": {
      const label =
        typeof node.props.label === "string"
          ? node.props.label
          : typeof node.props.language === "string"
            ? node.props.language
            : "";
      const caption = label ? `<figcaption>${escapeHtml(label)}</figcaption>` : "";
      const sizeClass = node.props.size === "s" ? " is-s" : "";
      return `<figure class="suraido-code${sizeClass}">${caption}<pre><code>${escapeHtml(extractText(node.children))}</code></pre></figure>`;
    }
    case "Comparison": {
      const ratio = v.safeParse(GridRatioSchema, node.props.ratio);
      const safeRatio = ratio.success
        ? ` style="grid-template-columns:${escapeHtml(ratio.output)}"`
        : "";
      return `<div class="suraido-cols"${safeRatio}>${inner}</div>`;
    }
    case "Column": {
      const heading =
        typeof node.props.heading === "string" ? `<h3>${escapeHtml(node.props.heading)}</h3>` : "";
      return `<div class="suraido-side">${heading}${inner}</div>`;
    }
    case "Table": {
      const headerRows: ElementNode[] = [];
      const bodyRows: ElementNode[] = [];
      for (const child of node.children) {
        if (child.kind === "element" && child.tag === "Row") {
          if (child.props.header === true) headerRows.push(child);
          else bodyRows.push(child);
        }
      }
      const renderRow = (r: ElementNode, isHeader: boolean) => {
        const tag = isHeader ? "th" : "td";
        const cells = r.children
          .filter((c): c is ElementNode => c.kind === "element" && c.tag === "Cell")
          .map(
            (c) => `<${tag}>${c.children.map((x) => nodeToStaticHtml(x, opts)).join("")}</${tag}>`,
          )
          .join("");
        return `<tr>${cells}</tr>`;
      };
      const thead =
        headerRows.length > 0
          ? `<thead>${headerRows.map((r) => renderRow(r, true)).join("")}</thead>`
          : "";
      const tbody = `<tbody>${bodyRows.map((r) => renderRow(r, false)).join("")}</tbody>`;
      return `<table class="suraido-matrix">${thead}${tbody}</table>`;
    }
    case "Stat": {
      const val =
        typeof node.props.value === "string" || typeof node.props.value === "number"
          ? escapeHtml(String(node.props.value))
          : escapeHtml(extractText(node.children));
      const label =
        typeof node.props.label === "string" ? `<span>${escapeHtml(node.props.label)}</span>` : "";
      return `<div class="suraido-stat"><b>${val}</b>${label}</div>`;
    }
    case "Callout": {
      const tone = node.props.tone === "muted" ? "muted" : "accent";
      return `<div class="genui-callout is-${tone}">${inner}</div>`;
    }
    case "Quote": {
      const cite =
        typeof node.props.cite === "string"
          ? `<footer class="genui-quote-cite">— ${escapeHtml(node.props.cite)}</footer>`
          : "";
      return `<blockquote class="genui-quote"><div>${inner}</div>${cite}</blockquote>`;
    }
    case "Image": {
      const safeSrc = sanitizeHttpsUrl(node.props.src, opts.allowedImageHosts);
      const alt = typeof node.props.alt === "string" ? node.props.alt : "";
      if (!safeSrc) {
        return `<div class="genui-blocked-media">Blocked image (${escapeHtml(alt)})</div>`;
      }
      const caption =
        typeof node.props.caption === "string"
          ? `<figcaption>${escapeHtml(node.props.caption)}</figcaption>`
          : "";
      return `<figure class="suraido-figure is-contain"><div class="suraido-figure-media"><img src="${escapeHtml(safeSrc)}" alt="${escapeHtml(alt)}" loading="lazy" referrerpolicy="no-referrer" /></div>${caption}</figure>`;
    }
    case "Link": {
      const safeHref = sanitizeHttpsUrl(node.props.href);
      if (!safeHref) return `<span>${inner}</span>`;
      return `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${inner}</a>`;
    }
    default:
      return "";
  }
}

import { THEME_TOKENS } from "./themes";

export interface BuiltHtmlArtifact {
  html: string;
  title: string;
  slideCount: number;
  theme: AllowedTheme;
  checksumSha256: string;
  errors: string[];
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Trusted static HTML build from parsed slide JSX (Spec §7.4 & §10).
 * Never executes model code; parses via ingenui schema allowlist and escapes all text/attributes.
 */
export async function buildStaticSlideHtml(
  jsxSource: string,
  opts: AdapterOptions = {},
): Promise<BuiltHtmlArtifact> {
  const errors: string[] = [];
  const parser = createParser({
    mismatchedTag: "autoclose",
    checks: createSlideSchemaChecks(),
    onJsxError(ev) {
      errors.push(`${ev.kind}: ${ev.message}`);
    },
  });
  parser.write(jsxSource);
  parser.end();

  const extracted = extractDeckFromAst(parser.getTree());
  const tokens = THEME_TOKENS[extracted.theme];
  const title = extracted.title ?? "Generated Presentation";

  const slidesMarkup = extracted.slides
    .map((slideNode, idx) => {
      const layout = typeof slideNode.props.layout === "string" ? slideNode.props.layout : "pad";
      const cls =
        layout === "cover"
          ? "suraido-pad suraido-center suraido-cover"
          : layout === "divider"
            ? "suraido-pad suraido-center suraido-divider"
            : layout === "center"
              ? "suraido-pad suraido-center"
              : "suraido-pad";
      const body = slideNode.children.map((c) => nodeToStaticHtml(c, opts)).join("\n");
      return `<section class="slide ${cls}" data-slide="${idx}" ${idx === 0 ? "" : "hidden"}>\n${body}\n</section>`;
    })
    .join("\n");

  const html = `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src https:;" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      --bg: ${tokens.bg};
      --fg: ${tokens.fg};
      --accent: ${tokens.accent};
      --muted: ${tokens.muted};
      --surface: ${tokens.surface};
      --font: "Noto Sans JP", "Hiragino Sans", "Yu Gothic UI", system-ui, sans-serif;
      --mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; height: 100%; background: #111; color: var(--fg); font-family: var(--font); overflow: hidden; }
    .viewport { position: fixed; inset: 0; display: grid; place-items: center; }
    .stage { width: 1920px; height: 1080px; background: var(--bg); transform: scale(var(--scale, 0.5)); transform-origin: center; position: relative; overflow: hidden; }
    .slide { width: 100%; height: 100%; padding: 96px 120px; font-size: 32px; line-height: 1.5; }
    .slide[hidden] { display: none; }
    .suraido-center { display: flex; flex-direction: column; justify-content: center; gap: 24px; }
    h1 { font-size: 92px; line-height: 1.15; margin: 0 0 24px; }
    h2 { font-size: 60px; line-height: 1.2; margin: 0 0 36px; }
    h3 { font-size: 40px; color: var(--accent); margin: 0 0 16px; }
    p { margin: 0 0 24px; }
    ul, ol { margin: 0 0 24px; padding-left: 1.4em; }
    li { margin-bottom: 14px; }
    .suraido-lead { font-size: 40px; font-weight: 600; }
    .suraido-aside { font-size: 26px; color: var(--muted); }
    .suraido-cols { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 64px; margin-top: 24px; }
    .suraido-code { background: var(--surface); border-radius: 16px; padding: 24px 32px; margin: 24px 0; }
    .suraido-code figcaption { font-size: 24px; color: var(--muted); margin-bottom: 12px; }
    .suraido-code pre { margin: 0; font-family: var(--mono); font-size: 28px; overflow-x: auto; }
    .suraido-matrix { width: 100%; border-collapse: collapse; margin: 24px 0; font-size: 30px; }
    .suraido-matrix th, .suraido-matrix td { padding: 14px 20px; text-align: left; border-bottom: 1px solid color-mix(in srgb, var(--fg) 18%, transparent); }
    .suraido-matrix th { color: var(--muted); }
    .suraido-stat b { display: block; font-size: 120px; color: var(--accent); line-height: 1.05; }
    .suraido-stat span { font-size: 28px; color: var(--muted); }
    .genui-callout { border-radius: 16px; padding: 24px 36px; margin-top: 28px; font-weight: 700; }
    .genui-callout.is-accent { background: var(--accent); color: #fff; }
    .genui-callout.is-muted { background: var(--surface); color: var(--fg); }
    .genui-quote { border-left: 6px solid var(--accent); background: var(--surface); padding: 20px 32px; margin: 24px 0; border-radius: 0 12px 12px 0; }
    .genui-quote-cite { margin-top: 12px; font-size: 24px; color: var(--muted); }
    .pager { position: fixed; right: 24px; bottom: 20px; color: #ddd; font-size: 16px; font-family: var(--mono); }
  </style>
</head>
<body>
  <div class="viewport">
    <main class="stage" id="stage">
      ${slidesMarkup || '<section class="slide suraido-pad suraido-center"><h1>Empty Presentation</h1></section>'}
    </main>
  </div>
  <div class="pager" id="pager">1 / ${Math.max(1, extracted.slides.length)}</div>
  <script>
    (function () {
      const slides = Array.from(document.querySelectorAll('.slide'));
      const stage = document.getElementById('stage');
      const pager = document.getElementById('pager');
      let index = 0;
      function fit() {
        const scale = Math.min(window.innerWidth / 1920, window.innerHeight / 1080);
        stage.style.setProperty('--scale', String(scale));
      }
      function show(next) {
        if (!slides.length) return;
        index = Math.max(0, Math.min(next, slides.length - 1));
        slides.forEach((el, i) => { el.hidden = i !== index; });
        pager.textContent = (index + 1) + ' / ' + slides.length;
      }
      window.addEventListener('resize', fit);
      window.addEventListener('keydown', function (e) {
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === ' ') { e.preventDefault(); show(index + 1); }
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); show(index - 1); }
        else if (e.key === 'Home') { e.preventDefault(); show(0); }
        else if (e.key === 'End') { e.preventDefault(); show(slides.length - 1); }
      });
      fit();
      show(0);
    })();
  </script>
</body>
</html>`;

  const checksumSha256 = await sha256Hex(html);
  return {
    html,
    title,
    slideCount: extracted.slides.length,
    theme: extracted.theme,
    checksumSha256,
    errors,
  };
}
