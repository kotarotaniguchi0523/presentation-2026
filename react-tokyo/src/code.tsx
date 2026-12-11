import {
  createHighlighter,
  renderTokens,
  type HighlightRenderNode,
} from "@tanstack/highlight/core";
import { ts } from "@tanstack/highlight/languages/ts";
import { createThemeCss } from "@tanstack/highlight/theme";
import { githubLightTheme } from "@tanstack/highlight/themes/github-light";

/** 使う言語だけを登録する（全部入りを読み込むと、使わない言語までバンドルに入る）。 */
const highlighter = createHighlighter({ languages: [ts] });

// 色は TanStack Highlight の GitHub Light。字の色の変数と `.th-keyword` などの規則をここで1回だけ入れる。
// 枠の余白と下地は、ほかのコードの枠と同じにする（slides.css の `pre.th-code`）。
document.head.append(
  Object.assign(document.createElement("style"), {
    textContent: createThemeCss({ light: githubLightTheme, includeBaseStyles: true }),
  }),
);

/**
 * TypeScript のコードを色付きで置く。TanStack Highlight で字句に分け、その結果を suraido.js の JSX に組む
 * （HTML の文字列を流し込まずに済む）。
 */
export function Code({ source, lang = "ts" }: { source: string; lang?: string }) {
  const { tokens } = highlighter.tokenize(source, { lang });
  return (
    <pre class={`th-code th-code--${lang}`} data-language={lang}>
      <code>{renderTokens(tokens).map(node)}</code>
    </pre>
  );
}

function node(n: HighlightRenderNode) {
  if (n.type === "text") return n.value;
  return <span class={n.classNames.join(" ")}>{n.children.map(node)}</span>;
}
