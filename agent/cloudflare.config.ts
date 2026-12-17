import { bindings, defineConfig, exports } from "cf/config";
import { defaultOidcAudience, WORKER_NAMES } from "./targets.ts";

export default defineConfig(({ mode, isPreview }) => {
  const isStaging = mode === "staging" || isPreview;
  const target = isStaging ? "staging" : "production";
  const workerName = WORKER_NAMES[target];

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
        OIDC_AUDIENCE: bindings.text(process.env.OIDC_AUDIENCE ?? defaultOidcAudience(target)),
        CF_ACCESS_TEAM_DOMAIN: bindings.text(process.env.CF_ACCESS_TEAM_DOMAIN ?? ""),
        CF_ACCESS_AUD: bindings.text(process.env.CF_ACCESS_AUD ?? ""),
        // Quick edits (Worker-side fast path). Empty values fall back to the defaults in
        // src/worker/fast-path/providers.ts. The optional GEMINI_API_KEY secret is deliberately not
        // declared: bindings.secret() makes a secret required, and a deploy without it would fail.
        FAST_PATH_MODEL: bindings.text(process.env.FAST_PATH_MODEL ?? ""),
        FAST_PATH_GEMINI_MODEL: bindings.text(process.env.FAST_PATH_GEMINI_MODEL ?? ""),
        FAST_PATH_CLAUDE_MODEL: bindings.text(process.env.FAST_PATH_CLAUDE_MODEL ?? ""),
        // Claude for quick edits without a stored key: Cloudflare exchanges the Worker's OIDC token
        // through Anthropic Workload Identity Federation. Declared only once the federation rule
        // (one per Worker: staging and production have different Worker IDs) is set at deploy.
        ...(process.env.CLAUDE_ORGANIZATION_ID && process.env.CLAUDE_FEDERATION_RULE_ID
          ? {
              CLAUDE: bindings.federatedCredential({
                provider: "anthropic",
                organizationId: process.env.CLAUDE_ORGANIZATION_ID,
                federationRuleId: process.env.CLAUDE_FEDERATION_RULE_ID,
                workspaceId: process.env.CLAUDE_WORKSPACE_ID || undefined,
                serviceAccountId: process.env.CLAUDE_SERVICE_ACCOUNT_ID || undefined,
              }),
            }
          : {}),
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
