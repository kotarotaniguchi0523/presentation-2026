import { toast } from "@ui-sdk/solid/toast";

/** GitHub Actions runs nothing listens to any more and that GitHub would not stop. */
export function warnUnstoppedRuns(runIds: readonly number[]): void {
  for (const runId of runIds) {
    toast.warning("GitHub 側の Run を止められませんでした", {
      description: `Run #${runId} が動き続けている可能性があります。GitHub Actions で確認して手動で停止してください。`,
    });
  }
}

/** The run ids an RPC error reports as left running (see dispatchRun in worker/orpc.ts). */
export function unstoppedRunsOf(err: unknown): number[] {
  const ids = (err as { data?: { unstoppedRunIds?: unknown } } | null)?.data?.unstoppedRunIds;
  return Array.isArray(ids) ? ids.filter((id): id is number => typeof id === "number") : [];
}
