import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig(({ mode, isPreview }) => {
  const isStaging = mode === "staging" || isPreview;
  const workerName = isStaging ? "gh-aw-generative-agent-staging" : "gh-aw-generative-agent";

  return {
    worker: {
      name: workerName,
      compatibilityDate: "2026-11-28",
      compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
      entrypoint: "src/worker/index.ts",
      assets: {
        notFoundHandling: "single-page-application",
        runWorkerFirst: [
          "/rpc/*",
          "/api/*",
          "/ws/*",
          "/assets/*",
          "/",
          "/conversations/*",
          "/compare",
          "/preview.html",
        ],
      },
      env: {
        GITHUB_TOKEN: bindings.secret(),
        GITHUB_CENTRAL_REPO_ID: bindings.text(process.env.GITHUB_CENTRAL_REPO_ID ?? ""),
        GITHUB_CENTRAL_OWNER: bindings.text(process.env.GITHUB_CENTRAL_OWNER ?? ""),
        GITHUB_CENTRAL_REPO: bindings.text(process.env.GITHUB_CENTRAL_REPO ?? ""),
        GITHUB_WORKFLOW_FILE: bindings.text(process.env.GITHUB_WORKFLOW_FILE ?? "agent.lock.yml"),
        GITHUB_WORKFLOW_REF: bindings.text(
          process.env.GITHUB_WORKFLOW_REF ?? (isStaging ? "staging" : "main"),
        ),
        ALLOWED_TARGET_REPOS: bindings.text(process.env.ALLOWED_TARGET_REPOS ?? ""),
        OIDC_AUDIENCE: bindings.text(
          process.env.OIDC_AUDIENCE ?? `https://${workerName}.workers.dev`,
        ),
        CF_ACCESS_TEAM_DOMAIN: bindings.text(process.env.CF_ACCESS_TEAM_DOMAIN ?? ""),
        CF_ACCESS_AUD: bindings.text(process.env.CF_ACCESS_AUD ?? ""),
        CONVERSATION_SESSION: bindings.durableObject({
          worker: workerName,
          exportName: "ConversationSessionDO",
        }),
        AI: bindings.ai(),
        ASSETS: bindings.assets(),
      },
      exports: {
        ConversationSessionDO: exports.durableObject({
          storage: "sqlite",
        }),
      },
    },
  };
});
