import { fetchGitHubActionsOidcToken } from "./relay";
import {
  DEFAULT_PI_SESSION_DIR,
  restoreSessionCheckpoint,
  sessionUrlFromWorkerWsUrl,
} from "./session-checkpoint";

/**
 * Pre-agent step, on the host: restore the conversation's Pi session from the Worker before the
 * bridge starts. Exits non-zero, failing the run, when a checkpoint exists but cannot be restored,
 * so Pi never starts a session unrelated to the conversation.
 */
async function main(): Promise<void> {
  const workerWsUrl = process.env.WORKER_WS_URL;
  const audience = process.env.OIDC_AUDIENCE;
  const sessionDir = process.env.GH_AW_PI_SESSION_DIR ?? DEFAULT_PI_SESSION_DIR;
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
    {
      restored: "[session-restore] Restored the conversation's Pi session\n",
      none: "[session-restore] No saved session: Pi starts a new one\n",
      legacy:
        "[session-restore] Dropped a Claude Code session saved before the move to Pi: Pi starts a new one\n",
    }[outcome],
  );
}

main().catch((err) => {
  process.stderr.write(
    `[session-restore] Fatal: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
