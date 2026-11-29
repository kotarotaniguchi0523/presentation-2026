import { getRouteApi, useNavigate } from "@tanstack/solid-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/solid-query";
import { Button } from "@ui-sdk/solid/button";
import { Checkbox, CheckboxGroup, CheckboxIndicator } from "@ui-sdk/solid/checkbox";
import { Field, FieldLabel } from "@ui-sdk/solid/field";
import { Input } from "@ui-sdk/solid/input";
import { Textarea } from "@ui-sdk/solid/textarea";
import { toast } from "@ui-sdk/solid/toast";
import { Toggle } from "@ui-sdk/solid/toggle";
import { For, Show, createSignal, onCleanup } from "solid-js";
import { unstoppedRunsOf, warnUnstoppedRuns } from "../unstopped-runs";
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
  const [voiceState, setVoiceState] = createSignal<VoiceInputState>({
    status: "idle",
    progress: 0,
    partial: "",
    error: null,
  });

  const voice = createVoiceInputController({
    onStateChange: setVoiceState,
    onCommitText(text) {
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
        toast.success(`Issue #${data.issue.issueNumber} でスライド制作を開始しました`);
        await navigate({
          to: "/conversations/$issueNumber",
          params: { issueNumber: String(data.issue.issueNumber) },
          search: { tab: "chat", slide: 0 },
        });
      },
      onError: (err) => {
        const unstopped = unstoppedRunsOf(err);
        if (unstopped.length > 0) warnUnstoppedRuns(unstopped);
        else toast.error(err instanceof Error ? err.message : "会話の作成に失敗しました");
      },
    }),
  );

  const handleSubmit = (ev: SubmitEvent) => {
    ev.preventDefault();
    const p = prompt().trim();
    if (!p) return;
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

        <form class="new-conv-form" onSubmit={handleSubmit}>
          <Field name="title" class="ui-field">
            <FieldLabel>タイトル（任意）</FieldLabel>
            <Input
              type="text"
              value={title()}
              onValueChange={setTitle}
              placeholder="例: Async React アーキテクチャ解説"
              maxlength={200}
            />
          </Field>

          <Show when={configQuery.data.allowedTargetRepos.length > 0}>
            <Field class="ui-field">
              <FieldLabel>調査対象リポジトリ（サーバー許可リスト）</FieldLabel>
              <CheckboxGroup
                class="repo-picker"
                aria-label="調査対象リポジトリ"
                value={selectedRepos()}
                onValueChange={setSelectedRepos}
              >
                <For each={configQuery.data.allowedTargetRepos}>
                  {(repo) => (
                    <label class="repo-chip">
                      <Checkbox value={repo} class="ui-checkbox">
                        <CheckboxIndicator aria-hidden="true">✓</CheckboxIndicator>
                      </Checkbox>
                      <span>{repo}</span>
                    </label>
                  )}
                </For>
              </CheckboxGroup>
            </Field>
          </Show>

          <Field name="prompt" class="ui-field">
            <FieldLabel>初期プロンプト</FieldLabel>
            <Textarea
              rows={5}
              value={prompt()}
              onValueChange={setPrompt}
              placeholder="スライドの構成・対象読者・比較したい観点などを入力..."
              required
            />
          </Field>

          <Show when={voiceState().partial}>
            {(partial) => <p class="voice-partial">音声認識中: {partial()}</p>}
          </Show>
          <Show when={voiceState().error}>{(err) => <p class="voice-error">{err()}</p>}</Show>

          <div class="home-actions">
            <Toggle
              class="btn-ghost"
              aria-label="日本語音声入力 (Moonshine)"
              pressed={voiceState().status === "listening"}
              onPressedChange={(pressed) => {
                if (pressed) void voice.start();
                else void voice.stop();
              }}
            >
              {voiceState().status === "listening"
                ? "⏹ 音声入力を停止"
                : voiceState().status === "loading"
                  ? `モデル読込中 ${Math.round(voiceState().progress * 100)}%`
                  : "🎙 日本語音声入力 (Moonshine)"}
            </Toggle>

            <Button
              type="submit"
              class="btn-primary"
              disabled={createMut.isPending}
              data-agent-confirm="GitHub Issue を作成してスライド制作を開始します"
            >
              {createMut.isPending ? "起動中…" : "スライド制作を開始"}
            </Button>
          </div>
        </form>
      </div>
    </section>
  );
}
