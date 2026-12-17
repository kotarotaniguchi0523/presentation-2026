// Pure helpers for reading the Worker's RPC errors (kept free of UI imports so Node tests load them).

/** The run ids an RPC error reports as left running (see dispatchRun in worker/orpc.ts). */
export function unstoppedRunsOf(err: unknown): number[] {
  const ids = (err as { data?: { unstoppedRunIds?: unknown } } | null)?.data?.unstoppedRunIds;
  return Array.isArray(ids) ? ids.filter((id): id is number => typeof id === "number") : [];
}

/** Quick-edit failures (see QuickEditFailure in worker/fast-path/quick-edit.ts); the deck is unchanged. */
const QUICK_EDIT_ERRORS = new Map(
  Object.entries({
    gemini_not_configured:
      "Gemini は設定されていません（Worker のシークレット GEMINI_API_KEY が必要です）。",
    claude_not_configured:
      "Claude は設定されていません（Worker に Anthropic の federated credential が必要です）。",
    workers_ai_unavailable: "この Worker では Workers AI を使えません。継続実行を使ってください。",
    no_deck: "まだスライドがありません。最初のデッキは継続実行で作ってください。",
    slide_out_of_range:
      "表示中のスライドがデッキにありません。プレビューの更新を待ってもう一度お試しください。",
    invalid_output:
      "モデルの出力が有効なスライドになりませんでした。スライドは変更していません。指示を変えるか継続実行をお試しください。",
    no_slide_in_view: "表示中のスライドが分からないため、スライド単位で修正できません。",
    locate_failed:
      "デッキの中でスライドの位置を特定できませんでした（文字列の中に <Slide> があるなど）。「デッキ全体」を選んで再実行してください。スライドは変更していません。",
    verify_failed:
      "修正結果の検証に失敗したため、スライドは変更していません。もう一度お試しください。",
    provider_failed: "モデルの呼び出しに失敗しました。スライドは変更していません。",
    provider_timeout: "モデルの応答が時間内に終わりませんでした。スライドは変更していません。",
  }),
);

/** User-facing text for an RPC error, in the page's language where the server's code is known. */
export function describeRpcError(err: unknown, fallback: string): string {
  const data = (err as { data?: { error?: unknown; runId?: unknown } } | null)?.data;
  if (data?.error === "github_cancel_failed") {
    return `GitHub が Run #${String(data.runId)} の停止を確認できませんでした。もう一度お試しください。`;
  }
  if (data?.error === "attach_failed")
    return "Run を会話に接続できませんでした。もう一度お試しください。";
  if (data?.error === "dispatch_withdrawn") return "この Run の起動は取り消されました。";
  if (data?.error === "run_already_active")
    return "この会話ではまだ Run が動いています。終わるのを待つか「Run停止」で止めてから、もう一度送信してください。";
  if (data?.error === "duplicate_dispatch") return "この指示は既に送信されています。";
  const quickEdit = QUICK_EDIT_ERRORS.get(data?.error as string);
  if (quickEdit) return quickEdit;
  return err instanceof Error ? err.message : fallback;
}
