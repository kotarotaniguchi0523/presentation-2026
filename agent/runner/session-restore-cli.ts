import { fetchGitHubActionsOidcToken } from "./relay";
import {
  DEFAULT_CLAUDE_CONFIG_DIR,
  restoreSessionCheckpoint,
  sessionUrlFromWorkerWsUrl,
} from "./session-checkpoint";

/**
 * Pre-agent step, on the host: restore the conversation's Claude Code session from the Worker
 * before the bridge starts. Exits non-zero, failing the run, when a checkpoint exists but cannot
 * be restored, so Claude never starts a session unrelated to the conversation.
 */
async function main(): Promise<void> {
  const workerWsUrl = process.env.WORKER_WS_URL;
  const audience = process.env.OIDC_AUDIENCE;
  const sessionDir = process.env.CLAUDE_CONFIG_DIR ?? DEFAULT_CLAUDE_CONFIG_DIR;
  if (!workerWsUrl || !audience) {
    throw new Error("Missing WORKER_WS_URL or OIDC_AUDIENCE");
  }
  const outcome = await restoreSessionCheckpoint(sessionDir, {
    url: sessionUrlFromWorkerWsUrl(workerWsUrl),
    getOidcToken: () => fetchGitHubActionsOidcToken(audience),
    // Up to 15 s of waiting, for a Worker still attaching the run (it answers 403 until then)
    attempts: 6,
  });
  process.stdout.write(
    outcome === "restored"
      ? "[session-restore] Restored the conversation's Claude session\n"
      : "[session-restore] No saved session: Claude starts a new one\n",
  );
}

main().catch((err) => {
  process.stderr.write(
    `[session-restore] Fatal: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
