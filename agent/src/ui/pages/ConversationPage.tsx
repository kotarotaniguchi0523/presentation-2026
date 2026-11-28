import { Link, getRouteApi, useNavigate } from "@tanstack/solid-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/solid-query";
import { For, Loading, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js";
import {
  SlidePreviewFrame,
  type DeckStateInfo,
  type PreviewBridgeHandle,
} from "../SlidePreviewFrame";
import { createConversationSocket } from "../useConversationSocket";
import { createVoiceInputController, type VoiceInputState } from "../voice-moonshine";

const conversationRouteApi = getRouteApi("/conversations/$issueNumber");

const ACK_LABEL: Record<string, string> = {
  do_accepted: "DO受理",
  runner_accepted: "Runner受理",
  model_accepted: "モデル受理",
};

export function ConversationWorkspacePage() {
  const ctx = conversationRouteApi.useRouteContext();
  const params = conversationRouteApi.useParams();
  const search = conversationRouteApi.useSearch();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const issueNumber = createMemo(() => {
    const n = Number.parseInt(params().issueNumber, 10);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  });

  const detailQuery = useQuery(() =>
    ctx().orpc.conversations.get.queryOptions({
      input: { issueNumber: issueNumber() ?? 1 },
      enabled: issueNumber() !== null,
    }),
  );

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
  });
  const [draft, setDraft] = createSignal("");
  const [actionMsg, setActionMsg] = createSignal<string | null>(null);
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
      setActionMsg(null);
    },
  );

  createEffect(
    () => detailQuery.data,
    (data) => {
      if (data) {
        live.syncInitialData(data);
      }
    },
  );

  const activeState = createMemo(() => live.state() ?? detailQuery.data?.state ?? null);
  const isRunning = createMemo(() => {
    const s = activeState()?.status;
    return s === "running" || s === "dispatching";
  });

  // Workers AI next-prompt suggestions (cached per title + slideCount via oRPC + TanStack Query)
  const suggestionsQuery = useQuery(() =>
    ctx().orpc.suggestions.next.queryOptions({
      input: {
        title: activeState()?.title ?? `Issue #${issueNumber() ?? 0}`,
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
        setActionMsg("前回セッションを引き継いで新しい Run を起動しました");
        void queryClient.invalidateQueries({
          queryKey: ctx().orpc.conversations.get.key({
            input: { issueNumber: issueNumber() ?? 1 },
          }),
        });
      },
      onError: (err) => setActionMsg(err instanceof Error ? err.message : "継続に失敗しました"),
    }),
  );

  const cancelMut = useMutation(() =>
    ctx().orpc.conversations.cancel.mutationOptions({
      onSuccess: () => setActionMsg("Workflow Run をキャンセルしました"),
      onError: (err) => setActionMsg(err instanceof Error ? err.message : "停止に失敗しました"),
    }),
  );

  const finalizeMut = useMutation(() =>
    ctx().orpc.conversations.finalize.mutationOptions({
      onSuccess: (res) => {
        setActionMsg(
          res.issueArtifactsSupported
            ? `GitHub Issue Artifact に保存しました (${res.artifact.slideCount} 枚)`
            : "HTML ビルド完了（Actions Artifact フォールバック確認済み）",
        );
      },
      onError: (err) => setActionMsg(err instanceof Error ? err.message : "確定保存に失敗しました"),
    }),
  );

  const voice = createVoiceInputController({
    onStateChange: setVoiceState,
    onCommitText(text) {
      // Never auto-submit recognized speech; append into draft for human review
      setDraft((prev) => (prev.trim() ? `${prev.trim()} ${text}` : text));
    },
  });
  onCleanup(() => {
    void voice.stop();
  });

  const handleSend = (ev?: SubmitEvent) => {
    ev?.preventDefault();
    const text = draft().trim();
    const num = issueNumber();
    if (!text || !num) return;

    const viewContext = {
      slideIndex: deckState().index,
      slideCount: deckState().total,
      step: deckState().step,
    };

    if (isRunning()) {
      const id = live.sendInput(text, viewContext);
      if (id) setDraft("");
      return;
    }

    const messageId =
      typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `msg-${Date.now()}`;
    void continueMut.mutate({
      issueNumber: num,
      prompt: text,
      messageId,
    });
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
      <div class="mobile-tabs">
        <button
          type="button"
          class={search().tab === "chat" ? "is-active" : ""}
          onClick={() => setMobileTab("chat")}
        >
          チャット
        </button>
        <button
          type="button"
          class={search().tab === "preview" ? "is-active" : ""}
          onClick={() => setMobileTab("preview")}
        >
          プレビュー ({deckState().total})
        </button>
      </div>

      <div class="panes">
        <section class={`chat-pane ${search().tab === "chat" ? "is-mobile-active" : ""}`}>
          <div class="pane-header">
            <div>
              <h2>
                #{issueNumber()} {activeState()?.title ?? ""}
              </h2>
              <div class="status-row">
                <span class={`badge badge-${activeState()?.status ?? "idle"}`}>
                  {activeState()?.status ?? "idle"}
                </span>
                <span class="badge">WS: {live.socketState()}</span>
                <Show when={activeState()?.activeRun}>
                  {(run) => <span class="badge">Run #{run().runId}</span>}
                </Show>
              </div>
            </div>
            <Show when={issueNumber()}>
              {(num) => (
                <Link
                  to="/compare"
                  search={{ left: num(), right: undefined }}
                  class="btn-ghost btn-sm"
                >
                  他案と比較
                </Link>
              )}
            </Show>
          </div>

          <Show when={live.lastError()}>
            {(err) => <div class="alert alert-error">{err()}</div>}
          </Show>
          <Show when={live.droppedGap()}>
            {(gap) => (
              <div class="alert alert-warn">
                一部イベント（seq {gap().fromSeq}–{gap().toSeq}
                ）が圧縮されました。最新スナップショットで復元済みです。
              </div>
            )}
          </Show>
          <Show when={actionMsg()}>{(msg) => <div class="alert alert-info">{msg()}</div>}</Show>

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

          {/* Workers AI Next-Prompt Suggestions (advisory chips; click fills draft, never auto-sends) */}
          <Loading fallback={null}>
            <Show when={suggestionsQuery.data.suggestions.length > 0}>
              <div class="suggestions-bar" aria-label="次回入力候補">
                <span class="suggestions-label">
                  {suggestionsQuery.data.source === "workers-ai" ? "✨ AI提案:" : "💡 候補:"}
                </span>
                <For each={suggestionsQuery.data.suggestions}>
                  {(item) => (
                    <button type="button" class="suggestion-chip" onClick={() => setDraft(item)}>
                      {item}
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </Loading>

          <form class="composer" onSubmit={handleSend}>
            <textarea
              rows={2}
              value={draft()}
              onInput={(e) => setDraft(e.currentTarget.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  handleSend();
                }
              }}
              placeholder={
                isRunning()
                  ? "実行中セッションへ追加指示を送信（Ctrl+Enter）"
                  : "前回のセッションを引き継いで追加指示（Ctrl+Enter）"
              }
            />
            <Show when={voiceState().partial}>
              {(partial) => <p class="voice-partial">音声認識中: {partial()}</p>}
            </Show>
            <Show when={voiceState().error}>{(err) => <p class="voice-error">{err()}</p>}</Show>
            <div class="composer-actions">
              <button
                type="button"
                class={`btn-ghost btn-sm ${voiceState().status === "listening" ? "is-recording" : ""}`}
                onClick={() => {
                  if (voiceState().status === "listening") void voice.stop();
                  else void voice.start();
                }}
              >
                {voiceState().status === "listening" ? "⏹ 停止" : "🎙 音声"}
              </button>

              <Show when={isRunning()}>
                <button type="button" class="btn-warn btn-sm" onClick={() => live.sendInterrupt()}>
                  中断 (SIGINT)
                </button>
                <button
                  type="button"
                  class="btn-danger btn-sm"
                  disabled={cancelMut.isPending}
                  onClick={() => {
                    const num = issueNumber();
                    if (num) void cancelMut.mutate({ issueNumber: num });
                  }}
                >
                  Run停止
                </button>
              </Show>

              <button
                type="submit"
                class="btn-primary btn-sm"
                disabled={!draft().trim() || continueMut.isPending}
              >
                {isRunning() ? "追加指示を送信" : "継続実行"}
              </button>
            </div>
          </form>
        </section>

        <section class={`preview-pane ${search().tab === "preview" ? "is-mobile-active" : ""}`}>
          <div class="pane-header">
            <div>
              <h2>スライドプレビュー</h2>
              <span class="badge">
                {deckState().finalized ? "確定済み" : "生成中 / 未確定"} · rev.
                {deckState().revision}
              </span>
            </div>
            <div class="preview-controls">
              <button
                type="button"
                class="btn-ghost btn-sm"
                onClick={() => bridge?.navigate("prev")}
              >
                ← 前へ
              </button>
              <span class="pager-indicator">
                {deckState().total > 0
                  ? `${deckState().index + 1} / ${deckState().total}`
                  : "0 / 0"}
              </span>
              <button
                type="button"
                class="btn-ghost btn-sm"
                onClick={() => bridge?.navigate("next")}
              >
                次へ →
              </button>
              <button
                type="button"
                class="btn-ghost btn-sm"
                onClick={() => bridge?.navigate("overview")}
              >
                一覧
              </button>
            </div>
          </div>

          <SlidePreviewFrame
            onReady={(h) => {
              bridge = h;
              live.setPreviewBridge(h);
            }}
            onDeckStateChange={(st) => setDeckState(st)}
          />

          <div class="preview-footer">
            <button
              type="button"
              class="btn-primary btn-sm"
              disabled={finalizeMut.isPending || deckState().total === 0}
              onClick={() => {
                const num = issueNumber();
                if (num) void finalizeMut.mutate({ issueNumber: num });
              }}
            >
              {finalizeMut.isPending ? "保存中…" : "確定保存 (Issue Artifact)"}
            </button>
            <Show when={issueNumber()}>
              {(num) => (
                <>
                  <a class="btn-ghost btn-sm" href={`/api/conversations/${num()}/export/html`}>
                    HTML ダウンロード
                  </a>
                  <a class="btn-ghost btn-sm" href={`/api/conversations/${num()}/export/jsx`}>
                    JSX ダウンロード
                  </a>
                </>
              )}
            </Show>
          </div>
        </section>
      </div>
    </div>
  );
}
