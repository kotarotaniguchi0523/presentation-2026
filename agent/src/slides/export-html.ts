import { createParser } from "@ingenui/incremental-jsx-parser/core";
import { collectPostRefs, extractDeckFromAst } from "./adapter";
import type { PostCard, PostRef } from "./post";
import { createSlideSchemaChecks, type AllowedTheme } from "./schema";

/**
 * The prebuilt viewer (src/slides/export-viewer.ts): suraido.js, the slide adapter and the deck
 * styles as one classic script and one stylesheet, with no further imports.
 */
export interface ExportViewer {
  js: string;
  css: string;
}

/** The element the viewer reads the deck from. */
export const EXPORT_DATA_ID = "suraido-export-data";

/** What the viewer is handed, as JSON. */
interface ExportData {
  jsx: string;
  allowedImageHosts?: readonly string[];
  posts?: readonly PostCard[];
}

export interface StaticExportOptions {
  allowedImageHosts?: readonly string[];
  /**
   * Reads the X posts the deck's slides name, so the file carries their text; without it a
   * `<Post>` shows its link alone.
   */
  resolvePosts?: (refs: readonly PostRef[]) => Promise<readonly PostCard[]>;
}

export interface BuiltHtmlArtifact {
  html: string;
  title: string;
  slideCount: number;
  theme: AllowedTheme;
  checksumSha256: string;
  /** The policy the file carries in its own meta tag, for a server to send as a header too. */
  contentSecurityPolicy: string;
  errors: string[];
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
}

/**
 * JSON that can neither end its <script> element nor open a comment in it, and that stays a
 * valid JS string literal if pasted into code (U+2028 and U+2029 end a line there).
 */
function jsonForScript(value: ExportData): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

/**
 * `</script` and `<!--` would end or derail the inline script, and the HTML parser would turn a
 * NUL into U+FFFD, so the browser would hash other text than the policy names. All three can
 * only sit in a string, template, regular expression or comment, where `\x3C` still reads as `<`
 * and `\x00` as NUL.
 */
function inlineScript(js: string): string {
  return js.replace(/<(?=\/script|!--)/gi, "\\x3C").replaceAll("\0", "\\x00");
}

/** `</style` can only sit in a CSS string or comment, where `\3c ` still reads as `<`. */
function inlineStyle(css: string): string {
  return css.replace(/<(?=\/style)/gi, "\\3c ");
}

async function sha256(input: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)));
}

/**
 * One self-contained HTML file that renders the deck with suraido.js, the same runtime, adapter
 * and stylesheets as the live preview (Spec §7.4 & §10).
 *
 * The JSX travels as inert JSON and is parsed in the viewer through the same schema allowlist,
 * so image URLs still pass sanitizeHttpsUrl. The only script that may run is the viewer itself,
 * pinned by its hash; nothing is fetched but https images.
 */
export async function buildStaticSlideHtml(
  jsxSource: string,
  viewer: ExportViewer,
  opts: StaticExportOptions = {},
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
  const postRefs = collectPostRefs(extracted.slides);
  const posts = postRefs.length > 0 && opts.resolvePosts ? await opts.resolvePosts(postRefs) : [];
  const title = extracted.title ?? "Generated Presentation";
  const script = inlineScript(viewer.js);
  const scriptHash = btoa(String.fromCharCode(...(await sha256(script))));
  const contentSecurityPolicy = `default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'unsafe-inline'; img-src https:; base-uri 'none'; form-action 'none'`;
  const data: ExportData = {
    jsx: jsxSource,
    allowedImageHosts: opts.allowedImageHosts,
    posts: posts.length > 0 ? posts : undefined,
  };

  const html = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy}" />
<title>${escapeHtml(title)}</title>
<style>${inlineStyle(viewer.css)}</style>
</head>
<body>
<div id="root"></div>
<script type="application/json" id="${EXPORT_DATA_ID}">${jsonForScript(data)}</script>
<script>${script}</script>
</body>
</html>
`;

  const checksumSha256 = Array.from(await sha256(html), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  return {
    html,
    title,
    slideCount: extracted.slides.length,
    theme: extracted.theme,
    checksumSha256,
    contentSecurityPolicy,
    errors,
  };
}
