import { mount, register } from "pele/core";
import flowchart from "pele/diagrams/flowchart";
import sequence from "pele/diagrams/sequence";
import type { Self } from "suraido.js";

// 使う図の種類だけを登録する。全部入りの `pele` を読み込むと、バンドルが 700KB を超える（slides と同じ）。
register(flowchart, sequence);

type Props = {
  /** Mermaid の記法の図。 */
  source: string;
  /** 図の文字の大きさ（1920x1080 のキャンバスの px）。図は縮めずに置くので、この値がそのまま見える大きさになる。 */
  font?: number;
  /**
   * シーケンス図の文（メッセージと注記）ごとの段。i 番目の値が、上から i 番目の文を見せる `<Step>` の番号。
   * 段の文は `<Step n={k} class="phase" data-phase={k}>` が出たときに濃くなる（slides.css）。
   */
  phases?: number[];
  class?: string;
};

/**
 * Mermaid の図を置く場所。中身は、スライドの `after` で `drawMermaid` が描く。
 * Pele は要素の中身を SVG に置き換えるので、記法は属性に残す。
 */
export function Mermaid({ source, font = 34, phases, class: cls }: Props) {
  return (
    <div
      class={cls ? `diagram ${cls}` : "diagram"}
      data-mermaid={source}
      data-font={String(font)}
      data-phases={phases?.join(",")}
    />
  );
}

/**
 * スライドの中の Mermaid の図を描く。スライドの setup で `drawMermaid(self)` と呼ぶ。
 *
 * suraido.js の `after` で、スライドが画面に出たあとに描き、`signal` でスライドを離れたときに
 * Pele の見張り（コンテナの幅）を止める。描いた印（data-drawn）で、二重に描かない。
 */
export function drawMermaid({ after, signal }: Pick<Self, "after" | "signal">): void {
  after(() => {
    for (const host of document.querySelectorAll<HTMLElement>("[data-mermaid]:not([data-drawn])")) {
      const source = host.dataset.mermaid ?? "";
      if (!source.trim()) continue;
      host.dataset.drawn = "1";
      try {
        const diagram = mount(host, source, {
          fontSize: Number(host.dataset.font ?? 34),
          padding: 8,
          zoom: false,
        });
        signal.addEventListener("abort", () => diagram.destroy());
        markPhases(host);
      } catch (error) {
        host.textContent = `図を描けませんでした: ${String(error)}`;
      }
    }
  });
}

/** Pele は文ごとに data-id="i0", "i1", … を振る。その番号に、段の番号を data-phase で付ける。 */
function markPhases(host: HTMLElement): void {
  const phases = host.dataset.phases?.split(",").map(Number);
  if (!phases) return;
  for (const el of host.querySelectorAll<SVGElement>("[data-id^='i']")) {
    const index = Number(el.dataset.id?.slice(1));
    const phase = phases[index];
    if (phase !== undefined) el.dataset.phase = String(phase);
  }
}
