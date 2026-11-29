import { toast } from "@ui-sdk/solid/toast";

/** GitHub Actions runs nothing listens to any more and that GitHub would not stop. */
export function warnUnstoppedRuns(runIds: readonly number[]): void {
  for (const runId of runIds) {
    toast.warning("GitHub 側の Run を止められませんでした", {
      description: `Run #${runId} が動き続けている可能性があります。GitHub Actions で確認して手動で停止してください。`,
    });
  }
}
