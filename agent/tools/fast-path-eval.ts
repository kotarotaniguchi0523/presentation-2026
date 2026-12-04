/**
 * Compare Workers AI models (and optionally Gemini) on the quick-edit task, with the owner's own
 * credentials. Not part of CI: it calls real model APIs and spends Neurons.
 *
 *   CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_API_TOKEN=… vp run eval:fast-path
 *
 * Optional: FAST_PATH_EVAL_MODELS (comma-separated model ids), FAST_PATH_EVAL_RUNS (repeats per
 * case, default 1), GEMINI_API_KEY (+ FAST_PATH_GEMINI_MODEL) to include Gemini, and
 * CLOUDFLARE_API_BASE to point at another endpoint. Each case goes through the same code as the
 * Worker (prompt, provider, validation), so "valid" means the Worker would have committed it.
 * The report (latency, validity, tokens, estimated Neurons, and every output) is written to
 * .fast-path-eval/ and summarised on the console.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { it } from "vite-plus/test";
import type { ViewContext } from "../src/protocol";
import {
  DEFAULT_GEMINI_MODEL,
  createGeminiProvider,
  createWorkersAiProvider,
  type AiRunner,
  type FastPathProvider,
} from "../src/worker/fast-path/providers";
import { runQuickEdit, type QuickEditScope } from "../src/worker/fast-path/quick-edit";

/** Free-plan candidates (none is among the models the 2026-07-28 change moved to Workers Paid). */
const DEFAULT_MODELS = [
  "@cf/google/gemma-4-26b-a4b-it",
  "@cf/zai-org/glm-4.7-flash",
  "@cf/qwen/qwen3-30b-a3b-fp8",
  "@cf/nvidia/nemotron-3-120b-a12b",
  "@cf/openai/gpt-oss-120b",
];

/** Neurons per million input / output tokens (developers.cloudflare.com/workers-ai/platform/pricing/). */
const NEURONS_PER_M: Record<string, [number, number]> = {
  "@cf/google/gemma-4-26b-a4b-it": [9091, 27273],
  "@cf/zai-org/glm-4.7-flash": [5500, 36400],
  "@cf/qwen/qwen3-30b-a3b-fp8": [4625, 30475],
  "@cf/nvidia/nemotron-3-120b-a12b": [45455, 136364],
  "@cf/openai/gpt-oss-120b": [31818, 68182],
  "@cf/meta/llama-4-scout-17b-16e-instruct": [24545, 77273],
  // Workers Paid (or AI Gateway credits) only
  "@cf/zai-org/glm-5.3-flash": [13636, 45455],
  "@cf/deepseek-ai/deepseek-v4.1-flash-1017": [27273, 109091],
};
const FREE_NEURONS_PER_DAY = 10_000;

const SALES_DECK = `<Deck title="社内勉強会: Edge で作る AI アプリ" theme="olivia">
  <Slide layout="cover">
    <Heading level={1}>Edge で作る AI アプリ</Heading>
    <Lead>Cloudflare Workers と Durable Objects で低遅延に</Lead>
  </Slide>
  <Slide path="problem">
    <Heading>なぜ Edge なのか</Heading>
    <List>
      <Item>ユーザーの近くで処理するため、往復の遅延が小さい</Item>
      <Item>サーバーの管理が不要で、スケールを意識しなくてよい</Item>
      <Item>リクエスト単位の課金で、小さく始められる</Item>
      <Item>グローバルに同じコードがそのまま動く</Item>
      <Item>Durable Objects で状態も持てる</Item>
      <Item>Workers AI でモデルもすぐ呼べる</Item>
    </List>
  </Slide>
  <Slide path="architecture">
    <Heading>構成のポイントとして押さえておくべきことの一覧</Heading>
    <Comparison ratio="1fr 1fr">
      <Column heading="Worker">
        <Paragraph>認証と RPC を受け持ち、モデルの呼び出しもここで行う。</Paragraph>
      </Column>
      <Column heading="Durable Object">
        <Paragraph>会話ごとに 1 つ。WebSocket でブラウザへ配信する。</Paragraph>
      </Column>
    </Comparison>
  </Slide>
  <Slide path="summary">
    <Heading>まとめ</Heading>
    <Callout tone="accent">小さく始めて、必要になったら Durable Objects を足す</Callout>
  </Slide>
</Deck>`;

const SHORT_DECK = `<Deck title="四半期レビュー" theme="noel">
  <Slide layout="cover"><Heading level={1}>四半期レビュー</Heading></Slide>
  <Slide><Heading>売上</Heading><Stat value="120%" label="前年同期比" /><Paragraph>新規顧客が伸びた。</Paragraph></Slide>
  <Slide><Heading>課題</Heading><List><Item>解約率が高い</Item><Item>サポートの応答が遅い</Item></List></Slide>
</Deck>`;

interface EvalCase {
  name: string;
  jsx: string;
  instruction: string;
  viewContext?: ViewContext;
  scope?: QuickEditScope;
}

const CASES: EvalCase[] = [
  {
    name: "箇条書きを 3 点に絞る",
    jsx: SALES_DECK,
    instruction: "箇条書きを重要な 3 点に絞って、それぞれ短くしてください。",
    viewContext: { slideIndex: 1, slideCount: 4 },
  },
  {
    name: "見出しを短く",
    jsx: SALES_DECK,
    instruction: "見出しを 15 文字以内に短くしてください。",
    viewContext: { slideIndex: 2, slideCount: 4 },
  },
  {
    name: "レイアウト修正（はみ出し）",
    jsx: SALES_DECK,
    instruction:
      "検出されたレイアウト警告（はみ出し・文字サイズ・コントラスト・画像エラー）を解消するようスライドを調整してください。",
    viewContext: {
      slideIndex: 0,
      slideCount: 4,
      layoutIssues: [
        { slideIndex: 1, kind: "clip_bottom", message: "Slide content overflows bottom by 180px" },
      ],
    },
  },
  {
    name: "2 枚に分割",
    jsx: SALES_DECK,
    instruction: "このスライドを Worker と Durable Object の 2 枚に分けてください。",
    viewContext: { slideIndex: 2, slideCount: 4 },
  },
  {
    name: "表を追加",
    jsx: SHORT_DECK,
    instruction: "課題と対策を 2 列の表にしてください。",
    viewContext: { slideIndex: 2, slideCount: 3 },
  },
  {
    name: "デッキ全体: 結論スライドを追加",
    jsx: SHORT_DECK,
    instruction: "最後に次の四半期のアクションを 3 点まとめたスライドを追加してください。",
    scope: "deck",
  },
];

/** The `AI` binding's `run`, over the Workers AI REST API (same inputs, same event stream). */
function restAiRunner(accountId: string, token: string, apiBase: string): AiRunner {
  return {
    async run(model, inputs, options) {
      const res = await fetch(`${apiBase}/accounts/${accountId}/ai/run/${model}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(inputs),
        signal: options?.signal,
      });
      if (!res.ok) throw new Error(`Workers AI ${res.status}: ${(await res.text()).slice(0, 300)}`);
      if (inputs.stream === true) return res.body;
      return ((await res.json()) as { result: unknown }).result;
    },
  };
}

interface Measured {
  provider: string;
  model: string;
  case: string;
  ok: boolean;
  error: string | null;
  detail: string | null;
  changed: boolean | null;
  latencyMs: number;
  firstTokenMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  neurons: number | null;
  reply: string;
  jsx: string | null;
}

/** Wrap a provider to record its raw reply, time to first token and token counts. */
function instrument(provider: FastPathProvider, startedAt: () => number) {
  const seen = {
    reply: "",
    firstTokenMs: null as number | null,
    usage: null as { inputTokens: number; outputTokens: number } | null,
  };
  const wrapped: FastPathProvider = {
    ...provider,
    async *streamSlideEdit(request) {
      for await (const delta of provider.streamSlideEdit({
        ...request,
        onUsage: (u) => (seen.usage = u),
      })) {
        seen.firstTokenMs ??= performance.now() - startedAt();
        seen.reply += delta;
        yield delta;
      }
    },
  };
  return { wrapped, seen };
}

async function measure(provider: FastPathProvider, c: EvalCase): Promise<Measured> {
  let started = 0;
  const { wrapped, seen } = instrument(provider, () => started);
  started = performance.now();
  const outcome = await runQuickEdit(
    wrapped,
    { jsx: c.jsx, instruction: c.instruction, viewContext: c.viewContext, scope: c.scope },
    { timeoutMs: 120_000 },
  );
  const latencyMs = performance.now() - started;
  const price = NEURONS_PER_M[provider.model];
  const neurons =
    price && seen.usage
      ? (seen.usage.inputTokens * price[0] + seen.usage.outputTokens * price[1]) / 1e6
      : null;
  return {
    provider: provider.id,
    model: provider.model,
    case: c.name,
    ok: outcome.ok,
    error: outcome.ok ? null : outcome.error,
    detail: outcome.ok ? null : outcome.detail,
    changed: outcome.ok ? outcome.changed : null,
    latencyMs: Math.round(latencyMs),
    firstTokenMs: seen.firstTokenMs === null ? null : Math.round(seen.firstTokenMs),
    inputTokens: seen.usage?.inputTokens ?? null,
    outputTokens: seen.usage?.outputTokens ?? null,
    neurons: neurons === null ? null : Math.round(neurons * 10) / 10,
    reply: seen.reply,
    jsx: outcome.ok ? outcome.jsx : null,
  };
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

function summarise(results: Measured[]): string {
  const rows = [
    "| model | valid | median latency | median first token | avg Neurons/edit | edits/day in free 10k |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const model of [...new Set(results.map((r) => r.model))]) {
    const mine = results.filter((r) => r.model === model);
    const valid = mine.filter((r) => r.ok && r.changed);
    const neurons = mine.flatMap((r) => (r.neurons === null ? [] : [r.neurons]));
    const avg = neurons.length ? neurons.reduce((a, b) => a + b, 0) / neurons.length : null;
    const firsts = mine.flatMap((r) => (r.firstTokenMs === null ? [] : [r.firstTokenMs]));
    rows.push(
      `| ${model} | ${valid.length}/${mine.length} | ${median(mine.map((r) => r.latencyMs))} ms | ${median(firsts) ?? "-"} ms | ${avg === null ? "-" : avg.toFixed(1)} | ${avg ? Math.floor(FREE_NEURONS_PER_DAY / avg) : "-"} |`,
    );
  }
  return rows.join("\n");
}

function details(results: Measured[]): string {
  return results
    .map(
      (r) =>
        `## ${r.model} — ${r.case}\n\n${r.ok ? (r.changed ? "valid" : "valid, unchanged") : `invalid: ${r.error} (${r.detail})`} · ${r.latencyMs} ms · tokens ${r.inputTokens ?? "?"}/${r.outputTokens ?? "?"} · Neurons ${r.neurons ?? "?"}\n\n\`\`\`\`jsx\n${r.reply}\n\`\`\`\``,
    )
    .join("\n\n");
}

const env = process.env;
const configured = Boolean(env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN);

it.skipIf(!configured)(
  "compares quick-edit models on Japanese edit instructions",
  async () => {
    const runner = restAiRunner(
      env.CLOUDFLARE_ACCOUNT_ID!,
      env.CLOUDFLARE_API_TOKEN!,
      env.CLOUDFLARE_API_BASE ?? "https://api.cloudflare.com/client/v4",
    );
    const models =
      env.FAST_PATH_EVAL_MODELS?.split(",")
        .map((m) => m.trim())
        .filter(Boolean) ?? DEFAULT_MODELS;
    const providers = models.map((m) => createWorkersAiProvider(runner, m));
    if (env.GEMINI_API_KEY) {
      providers.push(
        createGeminiProvider(
          env.GEMINI_API_KEY,
          env.FAST_PATH_GEMINI_MODEL || DEFAULT_GEMINI_MODEL,
        ),
      );
    }
    const runs = Math.max(1, Number(env.FAST_PATH_EVAL_RUNS ?? 1));

    const results: Measured[] = [];
    for (const provider of providers) {
      for (const c of CASES) {
        for (let i = 0; i < runs; i++) {
          const r = await measure(provider, c);
          results.push(r);
          console.log(
            `${r.model} | ${r.case} | ${r.ok ? (r.changed ? "valid" : "unchanged") : r.error} | ${r.latencyMs} ms`,
          );
        }
      }
    }

    const dir = resolve(import.meta.dirname, "../.fast-path-eval");
    mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replaceAll(":", "-");
    const summary = summarise(results);
    writeFileSync(resolve(dir, `report-${stamp}.json`), JSON.stringify(results, null, 2));
    writeFileSync(
      resolve(dir, `report-${stamp}.md`),
      `# Quick edit model comparison (${stamp})\n\n${summary}\n\n${details(results)}\n`,
    );
    console.log(`\n${summary}\n\nFull report: ${resolve(dir, `report-${stamp}.md`)}`);
  },
  30 * 60_000,
);
