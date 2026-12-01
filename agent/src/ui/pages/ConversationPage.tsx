import { Link, getRouteApi, useNavigate } from "@tanstack/solid-router";
import { useMutation, useQuery } from "@tanstack/solid-query";
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@ui-sdk/solid/alert-dialog";
import { Button } from "@ui-sdk/solid/button";
import { Field, FieldLabel } from "@ui-sdk/solid/field";
import { Tabs, TabsList, TabsTab } from "@ui-sdk/solid/tabs";
import { Textarea } from "@ui-sdk/solid/textarea";
import { toast } from "@ui-sdk/solid/toast";
import { Toggle } from "@ui-sdk/solid/toggle";
import { Toolbar, ToolbarButton } from "@ui-sdk/solid/toolbar";
import { For, Loading, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import {
  SlidePreviewFrame,
  type DeckStateInfo,
  type PreviewBridgeHandle,
} from "../SlidePreviewFrame";
import { isRunStreaming } from "../../protocol";
import { describeRpcError, unstoppedRunsOf } from "../rpc-errors";
import { warnUnstoppedRuns } from "../unstopped-runs";
import { createConversationSocket } from "../useConversationSocket";
import { createVoiceInputController, type VoiceInputState } from "../voice-moonshine";

const conversationRouteApi = getRouteApi("/conversations/$issueNumber");

const ACK_LABEL: Record<string, string> = {
  do_accepted: "DO受理",
  runner_accepted: "Runner受理",
  model_accepted: "モデル受理",
};

/** Composer copy per mode: talking to the live run, waiting for its checkpoint, or continuing. */
const COMPOSER_TEXT = {
  finalizing: {
    placeholder: "前回 Run のセッション保存が終わるまでお待ちください",
    submit: "保存処理中…",
  },
  live: { placeholder: "実行中セッションへ追加指示を送信（Ctrl+Enter）", submit: "追加指示を送信" },
  continue: {
    placeholder: "前回のセッションを引き継いで追加指示（Ctrl+Enter）",
    submit: "継続実行",
  },
} as const;

export function ConversationWorkspacePage() {
  const ctx = conversationRouteApi.useRouteContext();
  const params = conversationRouteApi.useParams();
  const search = conversationRouteApi.useSearch();
  const navigate = useNavigate();

  const issueNumber = createMemo(() => {
    const n = Number.parseInt(params().issueNumber, 10);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  });

  // The DO WebSocket is the single source of conversation state: it sends a full snapshot on connect.
  const live = createConversationSocket(issueNumber);
  let bridge: PreviewBridgeHandle | null = null;
  const [deckState, setDeckState] = createSignal<DeckStateInfo>({
    revision: 0,
    index: 0,
    step: 0,
    steps: 1,
    total: 0,
    finalized: false,
    errorCount: 0,
    errors: [],
    layoutIssues: [],
  });
  const [draft, setDraft] = createSignal("");
  const [voiceState, setVoiceState] = createSignal<VoiceInputState>({
    status: "idle",
    progress: 0,
    partial: "",
    error: null,
  });

  createEffect(
    () => issueNumber(),
    () => {
      setDraft("");
    },
  );

  createEffect(
    () => live.lastError(),
    (err) => {
      if (err) toast.error(err);
    },
  );

  createEffect(
    () => live.droppedGap(),
    (gap) => {
      if (gap) {
        toast.warning("一部イベントが圧縮されました", {
          description: `seq ${gap.fromSeq}–${gap.toSeq} は最新スナップショットで復元済みです。`,
        });
      }
    },
  );

  // A run is live once it is attached; "dispatching" without one is a dispatch still being made.
  const isRunning = createMemo(() => {
    const state = live.state();
    return state?.activeRun != null && isRunStreaming(state.status);
  });
  // Cancelling is also the way out of a dispatch that never attached a run (a claim still held).
  const canCancel = createMemo(() => {
    const status = live.state()?.status;
    return status !== undefined && isRunStreaming(status);
  });
  const isFinalizing = createMemo(() => live.state()?.status === "finalizing");
  // The repo-wide durable workflow queue waits while a run idles for follow-ups; ending it saves
  // the checkpoint and lets the next run start without sitting out the idle timeout.
  const canEndRun = createMemo(() => isRunning() && live.state()?.runnerConnection === "online");
  const [endRequestedRun, setEndRequestedRun] = createSignal<number | null>(null);
  const composerMode = createMemo(() =>
    isFinalizing() ? "finalizing" : isRunning() ? "live" : "continue",
  );

  // A run without a connected runner may have ended on GitHub's side (crash, cancel, or the
  // checkpoint upload after Claude exits), and a dispatch whose Worker died leaves a reservation
  // that the DO undoes when next read. Poll reconcile until the DO settles either; the resulting
  // state arrives over the WebSocket. Finalizing ends within seconds, so it is polled faster.
  useQuery(() => {
    const state = live.state();
    return ctx().orpc.conversations.reconcile.queryOptions({
      input: { issueNumber: issueNumber() ?? 1 },
      enabled:
        issueNumber() !== null &&
        state != null &&
        (state.activeRun === null
          ? state.status === "dispatching"
          : state.runnerConnection === "offline"),
      refetchInterval: isFinalizing() ? 10_000 : 30_000,
    });
  });

  const suggestionsQuery = useQuery(() =>
    ctx().orpc.suggestions.next.queryOptions({
      input: {
        title: live.state()?.title ?? `Issue #${issueNumber() ?? 0}`,
        lastPrompt: live
          .chatMessages()
          .filter((m) => m.role === "user")
          .at(-1)?.text,
        slideCount: deckState().total,
      },
      staleTime: 60_000,
    }),
  );

  const continueMut = useMutation(() =>
    ctx().orpc.conversations.continue.mutationOptions({
      onSuccess: () => {
        setDraft("");
        toast.info("前回セッションを引き継いで新しい Run を起動しました");
      },
      onError: (err) => {
        toast.error(describeRpcError(err, "継続に失敗しました"));
        warnUnstoppedRuns(unstoppedRunsOf(err));
      },
    }),
  );

  const cancelMut = useMutation(() =>
    ctx().orpc.conversations.cancel.mutationOptions({
      onSuccess: (res) => {
        toast.info(
          res.cancelled
            ? "会話の Run を停止しました"
            : "停止する Run はありませんでした（既に終了・停止済みか、別の Run に代わっていました）",
        );
        warnUnstoppedRuns(res.unstoppedRunIds);
      },
      onError: (err) => toast.error(describeRpcError(err, "停止に失敗しました")),
    }),
  );

  const finalizeMut = useMutation(() =>
    ctx().orpc.conversations.finalize.mutationOptions({
      onSuccess: (res) => {
        toast.success(
          res.issueArtifactsSupported
            ? `GitHub Issue Artifact に保存しました (${res.artifact.slideCount} 枚)`
            : "HTML ビルド完了（Actions Artifact フォールバック確認済み）",
        );
      },
      onError: (err) => toast.error(err instanceof Error ? err.message : "確定保存に失敗しました"),
    }),
  );

  const voice = createVoiceInputController({
    onStateChange: setVoiceState,
    onCommitText(text) {
      setDraft((prev) => (prev.trim() ? `${prev.trim()} ${text}` : text));
    },
  });
  onCleanup(() => {
    void voice.stop();
  });

  const buildViewContext = () => {
    const issues = deckState().layoutIssues;
    return {
      slideIndex: deckState().index,
      slideCount: deckState().total,
      layoutIssues: issues.length > 0 ? issues : undefined,
    };
  };

  const sendPromptText = (text: string) => {
    const num = issueNumber();
    const cleaned = text.trim();
    if (!cleaned || !num || isFinalizing()) return;

    const viewContext = buildViewContext();

    if (isRunning()) {
      const id = live.sendInput(cleaned, viewContext);
      if (id) setDraft("");
      return;
    }

    const messageId =
      typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `msg-${Date.now()}`;
    const issues = deckState().layoutIssues;
    const promptWithLayout =
      issues.length > 0
        ? `[Browser layout measurement]\n${issues.map((i) => `- Slide ${i.slideIndex + 1} (${i.kind}): ${i.message}`).join("\n")}\n\n${cleaned}`
        : cleaned;
    void continueMut.mutate({
      issueNumber: num,
      prompt: promptWithLayout,
      messageId,
    });
  };

  const handleSend = (ev?: SubmitEvent) => {
    ev?.preventDefault();
    sendPromptText(draft());
  };

  const setMobileTab = (tab: "chat" | "preview") => {
    const num = issueNumber();
    if (!num) return;
    void navigate({
      to: "/conversations/$issueNumber",
      params: { issueNumber: String(num) },
      search: { tab, slide: deckState().index },
      replace: true,
    });
  };

  return (
    <div class="conv-workspace">
      <Tabs
        class="mobile-tabs-root"
        value={search().tab}
        onValueChange={(next) => {
          if (next === "chat" || next === "preview") {
            setMobileTab(next);
          }
        }}
      >
        <TabsList class="mobile-tabs" aria-label="表示切替">
          <TabsTab value="chat">チャット</TabsTab>
          <TabsTab value="preview">プレビュー ({deckState().total})</TabsTab>
        </TabsList>
      </Tabs>

      <div class="panes">
        <section class={`chat-pane ${search().tab === "chat" ? "is-mobile-active" : ""}`}>
          <div class="pane-header">
            <div>
              <h2>
                #{issueNumber()} {live.state()?.title ?? ""}
              </h2>
              <div class="status-row">
                <span class={`badge badge-${live.state()?.status ?? "idle"}`}>
                  {live.state()?.status ?? "idle"}
                </span>
                <span class="badge">WS: {live.socketState()}</span>
                <Show when={live.state()?.activeRun}>
                  {(run) => <span class="badge">Run #{run().runId}</span>}
                </Show>
              </div>
            </div>
            <Show when={issueNumber()}>
              {(num) => (
                <Button
                  class="btn-ghost btn-sm"
                  render={(props) => (
                    <Link {...props} to="/compare" search={{ left: num(), right: undefined }} />
                  )}
                >
                  他案と比較
                </Button>
              )}
            </Show>
          </div>

          <div class="messages">
            <For each={live.chatMessages()}>
              {(m) => (
                <article class={`msg msg-${m.role}`}>
                  <div class="msg-meta">
                    <strong>
                      {m.role === "user"
                        ? "あなた"
                        : m.role === "assistant"
                          ? "Claude"
                          : "システム"}
                    </strong>
                    <Show when={m.ackStage}>
                      {(stage) => (
                        <span class={`ack-pill ack-${stage()}`}>
                          {ACK_LABEL[stage()] ?? stage()}
                        </span>
                      )}
                    </Show>
                  </div>
                  <p class="msg-body">{m.text}</p>
                </article>
              )}
            </For>
          </div>

          <Loading fallback={null}>
            <Show when={suggestionsQuery.data.suggestions.length > 0}>
              <Toolbar class="suggestions-bar" aria-label="次回入力候補">
                <span class="suggestions-label">
                  {suggestionsQuery.data.source === "workers-ai" ? "✨ AI提案:" : "💡 候補:"}
                </span>
                <For each={suggestionsQuery.data.suggestions}>
                  {(item) => (
                    <ToolbarButton class="suggestion-chip" onClick={() => setDraft(item)}>
                      {item}
                    </ToolbarButton>
                  )}
                </For>
              </Toolbar>
            </Show>
          </Loading>

          <form class="composer" onSubmit={handleSend}>
            <Field name="draft" class="ui-field">
              <FieldLabel class="sr-only">追加指示</FieldLabel>
              <Textarea
                rows={2}
                value={draft()}
                onValueChange={setDraft}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                    e.preventDefault();
                    handleSend();
                  }
                }}
                placeholder={COMPOSER_TEXT[composerMode()].placeholder}
              />
            </Field>
            <Show when={voiceState().partial}>
              {(partial) => <p class="voice-partial">音声認識中: {partial()}</p>}
            </Show>
            <Show when={voiceState().error}>{(err) => <p class="voice-error">{err()}</p>}</Show>
            <div class="composer-actions">
              <Toggle
                class="btn-ghost btn-sm"
                aria-label="会話の日本語音声入力"
                pressed={voiceState().status === "listening"}
                onPressedChange={(pressed) => {
                  if (pressed) void voice.start();
                  else void voice.stop();
                }}
              >
                {voiceState().status === "listening" ? "⏹ 停止" : "🎙 音声"}
              </Toggle>

              <Show when={isRunning()}>
                <Button
                  class="btn-warn btn-sm"
                  onClick={() => live.sendInterrupt()}
                  data-agent-confirm="実行中の Claude Code へ SIGINT 中断を送信します"
                >
                  中断 (SIGINT)
                </Button>
              </Show>
              <Show when={canEndRun()}>
                <Button
                  class="btn-ghost btn-sm"
                  disabled={endRequestedRun() === live.state()?.activeRun?.runId}
                  data-agent-confirm="実行中の Claude Code を今の応答の後で終了させ、セッションを保存します"
                  onClick={() => {
                    if (live.sendClose()) {
                      setEndRequestedRun(live.state()?.activeRun?.runId ?? null);
                      toast.info("今の応答が終わり次第 Run を終え、セッションを保存します");
                    }
                  }}
                >
                  この Run を終える
                </Button>
              </Show>
              <Show when={canCancel()}>
                <AlertDialog
                  onOpenChange={(_, details) => {
                    if (details.returnValue === "confirm") {
                      const num = issueNumber();
                      if (num) void cancelMut.mutate({ issueNumber: num });
                    }
                  }}
                >
                  <AlertDialogTrigger class="btn-danger btn-sm" disabled={cancelMut.isPending}>
                    Run停止
                  </AlertDialogTrigger>
                  <AlertDialogBackdrop class="ui-dialog-backdrop" />
                  <AlertDialogContent class="ui-dialog-content">
                    <AlertDialogTitle>Workflow Run を停止しますか？</AlertDialogTitle>
                    <AlertDialogDescription>
                      実行中の GitHub Actions Workflow Run をキャンセルします。
                    </AlertDialogDescription>
                    <div class="ui-dialog-actions">
                      <AlertDialogClose class="btn-ghost btn-sm">キャンセル</AlertDialogClose>
                      <AlertDialogClose
                        class="btn-danger btn-sm"
                        value="confirm"
                        data-agent-confirm="実行中の GitHub Actions Workflow Run を強制停止します"
                      >
                        停止を実行
                      </AlertDialogClose>
                    </div>
                  </AlertDialogContent>
                </AlertDialog>
              </Show>

              <Button
                type="submit"
                class="btn-primary btn-sm"
                disabled={!draft().trim() || continueMut.isPending || isFinalizing()}
                data-agent-confirm="エージェントへ追加指示を送信します"
              >
                {COMPOSER_TEXT[composerMode()].submit}
              </Button>
            </div>
          </form>
        </section>

        <section class={`preview-pane ${search().tab === "preview" ? "is-mobile-active" : ""}`}>
          <div class="pane-header">
            <div>
              <h2>スライドプレビュー</h2>
              <div class="status-row">
                <span class="badge">
                  {deckState().finalized ? "確定済み" : "生成中 / 未確定"} · rev.
                  {deckState().revision}
                </span>
                <Show when={deckState().layoutIssues.length > 0}>
                  <span
                    class="badge badge-dispatching"
                    title={deckState()
                      .layoutIssues.map((i) => `${i.kind}: ${i.message}`)
                      .join("\n")}
                  >
                    レイアウト警告 {deckState().layoutIssues.length} 件
                  </span>
                  <Button
                    class="btn-warn btn-sm"
                    data-agent-confirm="実ブラウザで検出したレイアウト崩れを Claude Code へ修正依頼します"
                    onClick={() =>
                      sendPromptText(
                        "検出されたレイアウト警告（はみ出し・文字サイズ・コントラスト・画像エラー）を解消するようスライドを調整してください。",
                      )
                    }
                  >
                    レイアウト修正を依頼
                  </Button>
                </Show>
              </div>
            </div>
            <Toolbar class="preview-controls" aria-label="スライド操作">
              <ToolbarButton
                class="btn-ghost btn-sm"
                aria-label="前のスライド"
                onClick={() => bridge?.navigate("prev")}
              >
                ← 前へ
              </ToolbarButton>
              <span class="pager-indicator">
                {deckState().total > 0
                  ? `${deckState().index + 1} / ${deckState().total}`
                  : "0 / 0"}
              </span>
              <ToolbarButton
                class="btn-ghost btn-sm"
                aria-label="次のスライド"
                onClick={() => bridge?.navigate("next")}
              >
                次へ →
              </ToolbarButton>
              <ToolbarButton
                class="btn-ghost btn-sm"
                aria-label="スライド一覧"
                onClick={() => bridge?.navigate("overview")}
              >
                一覧
              </ToolbarButton>
            </Toolbar>
          </div>

          <SlidePreviewFrame
            onReady={(h) => {
              bridge = h;
              live.setPreviewBridge(h);
            }}
            onDeckStateChange={(st) => setDeckState(st)}
          />

          <div class="preview-footer">
            <Button
              class="btn-primary btn-sm"
              disabled={finalizeMut.isPending || isRunning() || deckState().total === 0}
              data-agent-confirm="現在のスライドを GitHub Issue Artifact として確定保存します"
              onClick={() => {
                const num = issueNumber();
                if (num) void finalizeMut.mutate({ issueNumber: num });
              }}
            >
              {finalizeMut.isPending ? "保存中…" : "確定保存 (Issue Artifact)"}
            </Button>
            <Show when={issueNumber()}>
              {(num) => (
                <>
                  <Button
                    class="btn-ghost btn-sm"
                    render={(props) => (
                      <a {...props} href={`/api/conversations/${num()}/export/html`}>
                        HTML ダウンロード
                      </a>
                    )}
                  />
                  <Button
                    class="btn-ghost btn-sm"
                    render={(props) => (
                      <a {...props} href={`/api/conversations/${num()}/export/jsx`}>
                        JSX ダウンロード
                      </a>
                    )}
                  />
                </>
              )}
            </Show>
          </div>
        </section>
      </div>
    </div>
  );
}
