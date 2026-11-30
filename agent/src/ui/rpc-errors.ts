// Pure helpers for reading the Worker's RPC errors (kept free of UI imports so Node tests load them).

/** The run ids an RPC error reports as left running (see dispatchRun in worker/orpc.ts). */
export function unstoppedRunsOf(err: unknown): number[] {
  const ids = (err as { data?: { unstoppedRunIds?: unknown } } | null)?.data?.unstoppedRunIds;
  return Array.isArray(ids) ? ids.filter((id): id is number => typeof id === "number") : [];
}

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
  return err instanceof Error ? err.message : fallback;
}
