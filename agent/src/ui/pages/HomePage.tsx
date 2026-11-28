import { getRouteApi, useNavigate } from "@tanstack/solid-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/solid-query";
import { For, Show, createSignal, onCleanup } from "solid-js";
import { createVoiceInputController, type VoiceInputState } from "../voice-moonshine";

const homeRouteApi = getRouteApi("/");

export function HomeNewConversationPage() {
  const ctx = homeRouteApi.useRouteContext();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const configQuery = useQuery(() => ctx().orpc.config.get.queryOptions());

  const [title, setTitle] = createSignal("");
  const [prompt, setPrompt] = createSignal("");
  const [selectedRepos, setSelectedRepos] = createSignal<string[]>([]);
  const [errorMsg, setErrorMsg] = createSignal<string | null>(null);
  const [voiceState, setVoiceState] = createSignal<VoiceInputState>({
    status: "idle",
    progress: 0,
    partial: "",
    error: null,
  });

  const voice = createVoiceInputController({
    onStateChange: setVoiceState,
    onCommitText(text) {
      // Never auto-submit recognized speech; append into draft for human review
      setPrompt((prev) => (prev.trim() ? `${prev.trim()}\n${text}` : text));
    },
  });
  onCleanup(() => {
    void voice.stop();
  });

  const createMut = useMutation(() =>
    ctx().orpc.conversations.create.mutationOptions({
      onSuccess: async (data) => {
        await queryClient.invalidateQueries({
          queryKey: ctx().orpc.conversations.list.key(),
        });
        await navigate({
          to: "/conversations/$issueNumber",
          params: { issueNumber: String(data.issue.issueNumber) },
          search: { tab: "chat", slide: 0 },
        });
      },
      onError: (err) => {
        setErrorMsg(err instanceof Error ? err.message : "会話の作成に失敗しました");
      },
    }),
  );

  const toggleRepo = (repo: string) => {
    setSelectedRepos((prev) =>
      prev.includes(repo) ? prev.filter((r) => r !== repo) : [...prev, repo],
    );
  };

  const handleSubmit = (ev: SubmitEvent) => {
    ev.preventDefault();
    const p = prompt().trim();
    if (!p) return;
    setErrorMsg(null);
    const t = title().trim() || p.slice(0, 48);
    const messageId =
      typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `msg-${Date.now()}`;
    void createMut.mutate({
      title: t,
      prompt: p,
      messageId,
      targetRepos: selectedRepos(),
    });
  };

  return (
    <section class="home-stage">
      <div class="home-card">
        <h1>どんなスライドを作りますか？</h1>
        <p class="home-lead">
          自然言語の指示と調査対象リポジトリを指定すると、GitHub Actions 上の Claude Code
          がリアルタイムでスライドを生成します。
        </p>

        <Show when={errorMsg()}>
          {(msg) => (
            <div class="alert alert-error" role="alert">
              {msg()}
            </div>
          )}
        </Show>

        <form class="new-conv-form" onSubmit={handleSubmit}>
          <label>
            タイトル（任意）
            <input
              type="text"
              value={title()}
              onInput={(e) => setTitle(e.currentTarget.value)}
              placeholder="例: Async React アーキテクチャ解説"
              maxlength={200}
            />
          </label>

          <Show when={configQuery.data.allowedTargetRepos.length > 0}>
            <fieldset class="repo-picker">
              <legend>調査対象リポジトリ（サーバー許可リスト）</legend>
              <For each={configQuery.data.allowedTargetRepos}>
                {(repo) => (
                  <label class="repo-chip">
                    <input
                      type="checkbox"
                      checked={selectedRepos().includes(repo)}
                      onChange={() => toggleRepo(repo)}
                    />
                    {repo}
                  </label>
                )}
              </For>
            </fieldset>
          </Show>

          <label>
            初期プロンプト
            <textarea
              rows={5}
              value={prompt()}
              onInput={(e) => setPrompt(e.currentTarget.value)}
              placeholder="スライドの構成・対象読者・比較したい観点などを入力..."
              required
            />
          </label>

          <Show when={voiceState().partial}>
            {(partial) => <p class="voice-partial">音声認識中: {partial()}</p>}
          </Show>
          <Show when={voiceState().error}>{(err) => <p class="voice-error">{err()}</p>}</Show>

          <div class="home-actions">
            <button
              type="button"
              class={`btn-ghost ${voiceState().status === "listening" ? "is-recording" : ""}`}
              onClick={() => {
                if (voiceState().status === "listening") void voice.stop();
                else void voice.start();
              }}
            >
              {voiceState().status === "listening"
                ? "⏹ 音声入力を停止"
                : voiceState().status === "loading"
                  ? `モデル読込中 ${Math.round(voiceState().progress * 100)}%`
                  : "🎙 日本語音声入力 (Moonshine)"}
            </button>

            <button type="submit" class="btn-primary" disabled={createMut.isPending}>
              {createMut.isPending ? "起動中…" : "スライド制作を開始"}
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}
