import { getRouteApi } from "@tanstack/solid-router";
import { useMutation, useQuery } from "@tanstack/solid-query";
import { Button } from "@ui-sdk/solid/button";
import { Field, FieldLabel } from "@ui-sdk/solid/field";
import { Input } from "@ui-sdk/solid/input";
import { Textarea } from "@ui-sdk/solid/textarea";
import { Show, createEffect, createSignal } from "solid-js";
import { PREVIEW_CHANNEL } from "../../protocol";
import type { SlideDeckComparisonResult } from "../../slides/compare";
import { SlidePreviewFrame, type PreviewBridgeHandle } from "../SlidePreviewFrame";

const compareRouteApi = getRouteApi("/compare");

const DEFAULT_COMPARE_A =
  '<Deck title="簡潔案" theme="olivia"><Slide><Heading>課題と方針</Heading><List><Item>既存OSSを活用</Item><Item>境界だけ薄く接続</Item></List></Slide></Deck>';
const DEFAULT_COMPARE_B =
  '<Deck title="図解比較案" theme="dolch"><Slide><Heading>課題と方針</Heading><Comparison ratio="1fr 1fr"><Column heading="Before"><Paragraph>手書き実装が多い</Paragraph></Column><Column heading="After"><Paragraph>oRPC + Solid 2.0で統一</Paragraph></Column></Comparison></Slide><Slide><Heading>効果</Heading><Stat value="80%+" label="Mutation Score" /></Slide></Deck>';

export function ComparePromptsPage() {
  const ctx = compareRouteApi.useRouteContext();
  const search = compareRouteApi.useSearch();

  const [leftPrompt, setLeftPrompt] = createSignal("要点を簡潔な箇条書きでまとめて");
  const [rightPrompt, setRightPrompt] = createSignal("Before/After 比較と定量数値を強調して");
  const [leftJsx, setLeftJsx] = createSignal(DEFAULT_COMPARE_A);
  const [rightJsx, setRightJsx] = createSignal(DEFAULT_COMPARE_B);
  const [analysis, setAnalysis] = createSignal<SlideDeckComparisonResult | null>(null);

  let leftBridge: PreviewBridgeHandle | null = null;
  let rightBridge: PreviewBridgeHandle | null = null;

  const leftConvQuery = useQuery(() =>
    ctx().orpc.conversations.get.queryOptions({
      input: { issueNumber: search().left ?? 1 },
      enabled: search().left !== undefined,
    }),
  );
  const rightConvQuery = useQuery(() =>
    ctx().orpc.conversations.get.queryOptions({
      input: { issueNumber: search().right ?? 1 },
      enabled: search().right !== undefined,
    }),
  );

  createEffect(
    () => leftConvQuery.data,
    (data) => {
      if (data?.jsx) {
        setLeftJsx(data.jsx);
        setLeftPrompt(data.chatMessages.find((m) => m.role === "user")?.text ?? data.state.title);
      }
    },
  );
  createEffect(
    () => rightConvQuery.data,
    (data) => {
      if (data?.jsx) {
        setRightJsx(data.jsx);
        setRightPrompt(data.chatMessages.find((m) => m.role === "user")?.text ?? data.state.title);
      }
    },
  );

  const pushBothSnapshots = () => {
    leftBridge?.post({
      channel: PREVIEW_CHANNEL,
      type: "jsx.snapshot",
      revision: 1,
      text: leftJsx(),
      finalized: true,
    });
    rightBridge?.post({
      channel: PREVIEW_CHANNEL,
      type: "jsx.snapshot",
      revision: 1,
      text: rightJsx(),
      finalized: true,
    });
  };

  const compareMut = useMutation(() =>
    ctx().orpc.compare.analyze.mutationOptions({
      onSuccess: (res) => {
        setAnalysis(res);
        pushBothSnapshots();
      },
    }),
  );

  const runCompare = () => {
    pushBothSnapshots();
    void compareMut.mutate({
      left: { label: "案 A", prompt: leftPrompt(), jsx: leftJsx() },
      right: { label: "案 B", prompt: rightPrompt(), jsx: rightJsx() },
    });
  };

  return (
    <section class="compare-stage">
      <div class="pane-header">
        <div>
          <h2>プロンプト / スライド比較</h2>
          <p class="home-lead">
            2 つのプロンプト案・JSX を並べてプレビューし、`ingenui`
            パーサーで構造・枚数・エラー差分を比較します。
          </p>
        </div>
        <Button class="btn-primary" disabled={compareMut.isPending} onClick={runCompare}>
          {compareMut.isPending ? "比較分析中…" : "構造を比較 & プレビュー更新"}
        </Button>
      </div>

      <Show when={analysis()}>
        {(res) => (
          <div class="compare-summary">
            <div class="compare-metric">
              <span>スライド枚数差 (B - A)</span>
              <strong>
                {res().diff.slideCountDelta >= 0
                  ? `+${res().diff.slideCountDelta}`
                  : res().diff.slideCountDelta}
                （A: {res().left.slideCount} 枚 / B: {res().right.slideCount} 枚）
              </strong>
            </div>
            <div class="compare-metric">
              <span>JSX エラー数</span>
              <strong>
                A: {res().left.errorCount} 件 / B: {res().right.errorCount} 件
              </strong>
            </div>
            <div class="compare-metric">
              <span>共通見出し</span>
              <strong>{res().diff.sharedHeadings.join(", ") || "なし"}</strong>
            </div>
          </div>
        )}
      </Show>

      <div class="compare-grid">
        <div class="compare-col">
          <h3>案 A</h3>
          <Field name="promptA" class="ui-field">
            <FieldLabel>プロンプト A</FieldLabel>
            <Input type="text" value={leftPrompt()} onValueChange={setLeftPrompt} />
          </Field>
          <Field name="jsxA" class="ui-field">
            <FieldLabel>JSX A</FieldLabel>
            <Textarea rows={5} value={leftJsx()} onValueChange={setLeftJsx} />
          </Field>
          <div class="compare-preview-box">
            <SlidePreviewFrame
              resolvePosts={(urls) => ctx().orpc.posts.resolve.call({ urls })}
              title="Compare Preview A"
              onReady={(h) => {
                leftBridge = h;
                h.post({
                  channel: PREVIEW_CHANNEL,
                  type: "jsx.snapshot",
                  revision: 1,
                  text: leftJsx(),
                  finalized: true,
                });
              }}
            />
          </div>
        </div>

        <div class="compare-col">
          <h3>案 B</h3>
          <Field name="promptB" class="ui-field">
            <FieldLabel>プロンプト B</FieldLabel>
            <Input type="text" value={rightPrompt()} onValueChange={setRightPrompt} />
          </Field>
          <Field name="jsxB" class="ui-field">
            <FieldLabel>JSX B</FieldLabel>
            <Textarea rows={5} value={rightJsx()} onValueChange={setRightJsx} />
          </Field>
          <div class="compare-preview-box">
            <SlidePreviewFrame
              resolvePosts={(urls) => ctx().orpc.posts.resolve.call({ urls })}
              title="Compare Preview B"
              onReady={(h) => {
                rightBridge = h;
                h.post({
                  channel: PREVIEW_CHANNEL,
                  type: "jsx.snapshot",
                  revision: 1,
                  text: rightJsx(),
                  finalized: true,
                });
              }}
            />
          </div>
        </div>
      </div>
    </section>
  );
}
