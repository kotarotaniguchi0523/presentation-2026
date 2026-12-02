import { fetchGitHubActionsOidcToken, startHostRelay } from "./relay";
import {
  DEFAULT_CLAUDE_CONFIG_DIR,
  hostSecrets,
  sessionUrlFromWorkerWsUrl,
} from "./session-checkpoint";

async function main(): Promise<void> {
  const workerWsUrl = process.env.WORKER_WS_URL;
  const audience = process.env.OIDC_AUDIENCE;
  const ipcSocketPath = process.env.GH_AW_RELAY_SOCKET ?? "/tmp/gh-aw/relay/ipc.sock";
  const runId = Number.parseInt(process.env.GITHUB_RUN_ID ?? "0", 10);
  const attempt = Number.parseInt(process.env.GITHUB_RUN_ATTEMPT ?? "1", 10);

  if (!workerWsUrl || !audience) {
    process.stderr.write("[relay] Missing WORKER_WS_URL or OIDC_AUDIENCE\n");
    process.exit(1);
  }
  if (!Number.isSafeInteger(runId) || runId <= 0) {
    process.stderr.write("[relay] Missing valid GITHUB_RUN_ID\n");
    process.exit(1);
  }

  const getOidcToken = () => fetchGitHubActionsOidcToken(audience);
  const secrets = hostSecrets(process.env);
  const handle = await startHostRelay({
    workerWsUrl,
    ipcSocketPath,
    runId,
    attempt: Number.isSafeInteger(attempt) && attempt > 0 ? attempt : 1,
    getOidcToken,
    extraSecretsToRedact: secrets,
    session: {
      dir: process.env.CLAUDE_CONFIG_DIR ?? DEFAULT_CLAUDE_CONFIG_DIR,
      endpoint: { url: sessionUrlFromWorkerWsUrl(workerWsUrl), getOidcToken },
      secrets,
    },
  });

  const shutdown = async () => {
    await handle.close();
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
}

main().catch((err) => {
  process.stderr.write(`[relay] Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
