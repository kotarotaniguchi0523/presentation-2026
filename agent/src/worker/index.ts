import { vValidator } from "@hono/valibot-validator";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import {
  MAX_INPUT_CHARS,
  PositiveNumericStringSchema,
  RepoFullNameSchema,
  makeConversationId,
  type ChatRecord,
  type SessionState,
} from "../protocol";
import { buildStaticSlideHtml } from "../slides/export-html";
import { ConversationSessionDO } from "../session/conversation-do";
import {
  AuthError,
  JwksCache,
  extractAccessJwtFromRequest,
  extractBearerToken,
  verifyCloudflareAccessJwt,
  verifyGitHubOidcJwt,
  type AccessIdentity,
} from "./auth";
import { createGitHubClient, type GitHubClient } from "./github";

export { ConversationSessionDO };

export interface WorkerEnv {
  CONVERSATION_SESSION: DurableObjectNamespace;
  ASSETS?: Fetcher;
  GITHUB_TOKEN: string;
  GITHUB_CENTRAL_REPO_ID: string;
  GITHUB_CENTRAL_OWNER: string;
  GITHUB_CENTRAL_REPO: string;
  GITHUB_WORKFLOW_FILE: string;
  GITHUB_WORKFLOW_REF: string;
  ALLOWED_TARGET_REPOS: string;
  OIDC_AUDIENCE: string;
  CF_ACCESS_TEAM_DOMAIN: string;
  CF_ACCESS_AUD: string;
}

export interface WorkerDependencies {
  jwksCache?: JwksCache;
  githubFactory?: (env: WorkerEnv) => GitHubClient;
  nowSec?: () => number;
}

const TargetReposArraySchema = v.pipe(
  v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
  v.maxLength(10),
);

const CreateConversationBodySchema = v.object({
  title: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  prompt: v.pipe(v.string(), v.minLength(1), v.maxLength(MAX_INPUT_CHARS)),
  messageId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  targetRepos: v.optional(TargetReposArraySchema, () => []),
});

const ContinueConversationBodySchema = v.object({
  prompt: v.pipe(v.string(), v.minLength(1), v.maxLength(MAX_INPUT_CHARS)),
  messageId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  targetRepos: v.optional(TargetReposArraySchema),
});

const issueParam = vValidator(
  "param",
  v.object({ issueNumber: PositiveNumericStringSchema }),
  (result, c) => {
    if (!result.success) return c.json({ error: "invalid_issue_number" }, 400);
  },
);

const exportParam = vValidator(
  "param",
  v.object({ issueNumber: PositiveNumericStringSchema, format: v.picklist(["html", "jsx"]) }),
  (result, c) => {
    if (!result.success) return c.json({ error: "invalid_export_request" }, 400);
  },
);

function jsonBody<S extends v.GenericSchema>(schema: S) {
  return vValidator("json", schema, (result, c) => {
    if (!result.success) return c.json({ error: "invalid_request", issues: result.issues }, 400);
  });
}

export function parseAllowedRepos(raw: string | undefined): Set<string> {
  const set = new Set<string>();
  for (const entry of raw?.split(",") ?? []) {
    const parsed = v.safeParse(RepoFullNameSchema, entry);
    if (parsed.success) set.add(parsed.output);
  }
  return set;
}

export function validateRequestedTargetRepos(
  requested: readonly string[],
  allowed: ReadonlySet<string>,
): { ok: true; normalized: string[] } | { ok: false; rejected: string[] } {
  const rejected: string[] = [];
  const normalized: string[] = [];
  for (const repo of requested) {
    const clean = repo.trim();
    if (!allowed.has(clean.toLowerCase())) {
      rejected.push(clean);
    } else if (!normalized.includes(clean)) {
      normalized.push(clean);
    }
  }
  if (rejected.length > 0) {
    return { ok: false, rejected };
  }
  return { ok: true, normalized };
}

function wsOrigin(requestUrl: string): string {
  const url = new URL(requestUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.origin;
}

function getConversationStub(env: WorkerEnv, issueNumber: number): DurableObjectStub {
  const conversationId = makeConversationId(env.GITHUB_CENTRAL_REPO_ID, issueNumber);
  const id = env.CONVERSATION_SESSION.idFromName(conversationId);
  return env.CONVERSATION_SESSION.get(id);
}

function buildExpectedWorkflowRef(env: WorkerEnv): string {
  const ref = env.GITHUB_WORKFLOW_REF.startsWith("refs/")
    ? env.GITHUB_WORKFLOW_REF
    : `refs/heads/${env.GITHUB_WORKFLOW_REF}`;
  return `${env.GITHUB_CENTRAL_OWNER}/${env.GITHUB_CENTRAL_REPO}/.github/workflows/${env.GITHUB_WORKFLOW_FILE}@${ref}`;
}

export function createWorkerApp(deps: WorkerDependencies = {}) {
  const jwksCache = deps.jwksCache ?? new JwksCache();
  const nowSec = deps.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const getGitHub = (env: WorkerEnv): GitHubClient => {
    if (deps.githubFactory) return deps.githubFactory(env);
    return createGitHubClient({
      token: env.GITHUB_TOKEN,
      owner: env.GITHUB_CENTRAL_OWNER,
      repo: env.GITHUB_CENTRAL_REPO,
      repositoryId: env.GITHUB_CENTRAL_REPO_ID,
      workflowFile: env.GITHUB_WORKFLOW_FILE,
      workflowRef: env.GITHUB_WORKFLOW_REF,
    });
  };

  const app = new Hono<{ Bindings: WorkerEnv; Variables: { user: AccessIdentity } }>();

  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      return c.json({ error: "invalid_request", message: err.message }, err.status);
    }
    const message = err instanceof Error ? err.message : "Unexpected worker error";
    return c.json({ error: "internal_error", message }, 502);
  });

  app.get("/api/health", (c) => c.json({ ok: true }));

  // Cloudflare Access authentication middleware for ALL browser API and browser WebSocket routes (Spec §11.1)
  const requireHumanAccess = async (
    c: {
      req: { raw: Request };
      env: WorkerEnv;
      set: (k: "user", v: AccessIdentity) => void;
      json: (body: unknown, status?: number) => Response;
    },
    next: () => Promise<void>,
  ) => {
    const token = extractAccessJwtFromRequest(c.req.raw);
    if (!token) {
      return c.json({ error: "unauthorized", message: "Missing Cloudflare Access JWT" }, 401);
    }
    try {
      const user = await verifyCloudflareAccessJwt(
        token,
        {
          teamDomain: c.env.CF_ACCESS_TEAM_DOMAIN,
          audience: c.env.CF_ACCESS_AUD,
        },
        jwksCache,
        nowSec(),
      );
      c.set("user", user);
      await next();
    } catch (err) {
      if (err instanceof AuthError) {
        return c.json({ error: err.code, message: err.message }, err.status);
      }
      return c.json({ error: "auth_error", message: "Authentication failed" }, 401);
    }
  };

  app.use("/api/config", requireHumanAccess);
  app.use("/api/conversations", requireHumanAccess);
  app.use("/api/conversations/*", requireHumanAccess);
  app.use("/ws/browser/*", requireHumanAccess);

  app.get("/api/config", (c) => {
    const allowedRepos = [...parseAllowedRepos(c.env.ALLOWED_TARGET_REPOS)];
    return c.json({
      centralRepo: `${c.env.GITHUB_CENTRAL_OWNER}/${c.env.GITHUB_CENTRAL_REPO}`,
      allowedTargetRepos: allowedRepos,
      user: c.get("user").email,
    });
  });

  app.get("/api/conversations", async (c) => {
    const gh = getGitHub(c.env);
    const issues = await gh.listConversationIssues();
    return c.json({ conversations: issues });
  });

  app.post("/api/conversations", jsonBody(CreateConversationBodySchema), async (c) => {
    const body = c.req.valid("json");

    const allowed = parseAllowedRepos(c.env.ALLOWED_TARGET_REPOS);
    const repoCheck = validateRequestedTargetRepos(body.targetRepos, allowed);
    if (!repoCheck.ok) {
      return c.json(
        {
          error: "disallowed_target_repos",
          rejected: repoCheck.rejected,
          message: "One or more requested repositories are not in the server allowlist",
        },
        403,
      );
    }

    const gh = getGitHub(c.env);
    const issue = await gh.createConversationIssue({
      title: body.title,
      targetRepos: repoCheck.normalized,
    });

    const stub = getConversationStub(c.env, issue.issueNumber);
    await stub.fetch("https://do.internal/internal/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        repositoryId: c.env.GITHUB_CENTRAL_REPO_ID,
        issueNumber: issue.issueNumber,
        issueUrl: issue.htmlUrl,
        title: issue.title,
        targetRepos: repoCheck.normalized,
      }),
    });

    const origin = wsOrigin(c.req.url);
    const runRef = await gh.dispatchWorkflow({
      issueNumber: issue.issueNumber,
      prompt: body.prompt,
      targetRepos: repoCheck.normalized,
      workerWsUrl: `${origin}/ws/runner/${issue.issueNumber}`,
    });

    const dispatchRes = await stub.fetch("https://do.internal/internal/dispatch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        runRef,
        initialPromptMessageId: body.messageId,
        initialPromptText: body.prompt,
      }),
    });
    const dispatchBody = (await dispatchRes.json()) as { state?: SessionState; error?: string };
    return c.json({ issue, state: dispatchBody.state }, 201);
  });

  async function reconcileIfRunnerOffline(
    env: WorkerEnv,
    stub: DurableObjectStub,
    state: SessionState,
  ): Promise<SessionState> {
    if (!state.activeRun || state.runnerConnection === "online") {
      return state;
    }
    try {
      const gh = getGitHub(env);
      const runInfo = await gh.getWorkflowRun(state.activeRun.runId);
      if (runInfo.status === "completed") {
        const recRes = await stub.fetch("https://do.internal/internal/reconcile-run", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            runId: state.activeRun.runId,
            attempt: state.activeRun.attempt,
            conclusion: runInfo.conclusion,
          }),
        });
        if (recRes.ok) {
          const recBody = (await recRes.json()) as { state?: SessionState };
          if (recBody.state) return recBody.state;
        }
      }
    } catch {
      // Do not fail state read if GitHub API is temporarily unreachable
    }
    return state;
  }

  app.get("/api/conversations/:issueNumber", issueParam, async (c) => {
    const { issueNumber } = c.req.valid("param");
    const stub = getConversationStub(c.env, issueNumber);
    const res = await stub.fetch("https://do.internal/internal/state");
    if (res.status === 404) {
      return c.json({ error: "conversation_not_found" }, 404);
    }
    const body = (await res.json()) as {
      state: SessionState;
      jsx: string;
      jsxFinalized: boolean;
      chatMessages: ChatRecord[];
    };
    const reconciledState = await reconcileIfRunnerOffline(c.env, stub, body.state);
    return c.json({ ...body, state: reconciledState });
  });

  app.post("/api/conversations/:issueNumber/reconcile", issueParam, async (c) => {
    const { issueNumber } = c.req.valid("param");
    const stub = getConversationStub(c.env, issueNumber);
    const res = await stub.fetch("https://do.internal/internal/state");
    if (!res.ok) return c.json({ error: "conversation_not_found" }, 404);
    const { state } = (await res.json()) as { state: SessionState };
    const nextState = await reconcileIfRunnerOffline(c.env, stub, state);
    return c.json({ state: nextState });
  });

  app.post(
    "/api/conversations/:issueNumber/continue",
    issueParam,
    jsonBody(ContinueConversationBodySchema),
    async (c) => {
      const { issueNumber } = c.req.valid("param");
      const body = c.req.valid("json");

      const stub = getConversationStub(c.env, issueNumber);
      const stateRes = await stub.fetch("https://do.internal/internal/state");
      if (!stateRes.ok) {
        return c.json({ error: "conversation_not_found" }, 404);
      }
      const { state: rawState } = (await stateRes.json()) as { state: SessionState };
      const state = await reconcileIfRunnerOffline(c.env, stub, rawState);

      const targetRepos = body.targetRepos ?? state.targetRepos;
      const allowed = parseAllowedRepos(c.env.ALLOWED_TARGET_REPOS);
      const repoCheck = validateRequestedTargetRepos(targetRepos, allowed);
      if (!repoCheck.ok) {
        return c.json({ error: "disallowed_target_repos", rejected: repoCheck.rejected }, 403);
      }

      const gh = getGitHub(c.env);
      const origin = wsOrigin(c.req.url);
      const runRef = await gh.dispatchWorkflow({
        issueNumber,
        prompt: body.prompt,
        targetRepos: repoCheck.normalized,
        continuationRunId: state.lastCheckpointRun?.runId,
        workerWsUrl: `${origin}/ws/runner/${issueNumber}`,
      });

      const dispatchRes = await stub.fetch("https://do.internal/internal/dispatch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          runRef,
          initialPromptMessageId: body.messageId,
          initialPromptText: body.prompt,
        }),
      });
      if (!dispatchRes.ok) {
        const errBody = await dispatchRes.json();
        return c.json(errBody, dispatchRes.status as 409);
      }
      return c.json(await dispatchRes.json());
    },
  );

  app.post("/api/conversations/:issueNumber/cancel", issueParam, async (c) => {
    const { issueNumber } = c.req.valid("param");
    const stub = getConversationStub(c.env, issueNumber);
    const stateRes = await stub.fetch("https://do.internal/internal/state");
    if (!stateRes.ok) return c.json({ error: "conversation_not_found" }, 404);
    const { state } = (await stateRes.json()) as { state: SessionState };

    if (state.activeRun) {
      const gh = getGitHub(c.env);
      await gh.cancelWorkflowRun(state.activeRun.runId);
    }

    const cancelRes = await stub.fetch("https://do.internal/internal/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId: state.activeRun?.runId }),
    });
    return c.json(await cancelRes.json());
  });

  app.post("/api/conversations/:issueNumber/finalize", issueParam, async (c) => {
    const { issueNumber } = c.req.valid("param");
    const stub = getConversationStub(c.env, issueNumber);
    const stateRes = await stub.fetch("https://do.internal/internal/state");
    if (!stateRes.ok) return c.json({ error: "conversation_not_found" }, 404);
    const { state, jsx } = (await stateRes.json()) as { state: SessionState; jsx: string };

    if (!jsx.trim()) {
      return c.json({ error: "no_jsx_to_finalize" }, 400);
    }

    const built = await buildStaticSlideHtml(jsx);
    const gh = getGitHub(c.env);

    const htmlSave = await gh.saveIssueArtifact({
      issueNumber,
      name: `slides-rev-${state.revision}.html`,
      type: "embedded_html",
      body: built.html,
    });
    const jsxSave = htmlSave.supported
      ? await gh.saveIssueArtifact({
          issueNumber,
          name: `slides-rev-${state.revision}.jsx`,
          type: "generic",
          body: jsx,
        })
      : { supported: false, artifactId: null, htmlUrl: null, fallbackRequired: true };

    const refRun = state.activeRun ?? state.lastCheckpointRun;
    let artifactSaved: "saved" | "failed" = htmlSave.supported ? "saved" : "failed";
    let artifactId = htmlSave.artifactId;
    let artifactUrl = htmlSave.htmlUrl;
    let sourceArtifactUrl = jsxSave.htmlUrl;

    // Fallback to GitHub Actions Artifacts if Issue Artifacts API is unavailable (Spec §10)
    if (htmlSave.fallbackRequired && refRun) {
      const runArtifacts = await gh.listRunArtifacts(refRun.runId);
      const slideArt = runArtifacts.find(
        (a) => !a.expired && a.name.startsWith("slide-source-run-"),
      );
      if (slideArt) {
        artifactSaved = "saved";
        artifactId = slideArt.id;
        sourceArtifactUrl = slideArt.archiveDownloadUrl;
        artifactUrl = `https://github.com/${c.env.GITHUB_CENTRAL_OWNER}/${c.env.GITHUB_CENTRAL_REPO}/actions/runs/${refRun.runId}`;
      }
    }

    if (refRun) {
      const confirmRes = await stub.fetch("https://do.internal/internal/confirm-persistence", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          runId: refRun.runId,
          attempt: refRun.attempt,
          persistence: {
            artifactSaved,
            artifactId,
            artifactUrl,
            artifactChecksum: built.checksumSha256,
            sourceArtifactUrl,
          },
          finalStatus: "idle",
        }),
      });
      const confirmBody = await confirmRes.json();
      return c.json({
        artifact: built,
        issueArtifactsSupported: htmlSave.supported,
        usedActionsArtifactFallback: htmlSave.fallbackRequired && artifactSaved === "saved",
        confirm: confirmBody,
      });
    }

    return c.json({ artifact: built, issueArtifactsSupported: htmlSave.supported });
  });

  app.get("/api/conversations/:issueNumber/export/:format", exportParam, async (c) => {
    const { issueNumber, format } = c.req.valid("param");
    const stub = getConversationStub(c.env, issueNumber);
    const stateRes = await stub.fetch("https://do.internal/internal/state");
    if (!stateRes.ok) return c.json({ error: "conversation_not_found" }, 404);
    const { state, jsx } = (await stateRes.json()) as { state: SessionState; jsx: string };

    if (format === "jsx") {
      return new Response(jsx, {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Disposition": `attachment; filename="slides-issue-${issueNumber}-rev-${state.revision}.jsx"`,
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    const built = await buildStaticSlideHtml(jsx);
    return new Response(built.html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Disposition": `attachment; filename="slides-issue-${issueNumber}-rev-${state.revision}.html"`,
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src https:;",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  // Authenticated Browser WebSocket Upgrade -> DO internal binding (Spec §11.1)
  app.get("/ws/browser/:issueNumber", issueParam, async (c) => {
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
      return c.text("Expected WebSocket upgrade", 426);
    }
    const { issueNumber } = c.req.valid("param");
    const stub = getConversationStub(c.env, issueNumber);

    const url = new URL(c.req.url);
    const forwardHeaders = new Headers(c.req.raw.headers);
    forwardHeaders.set("X-Socket-Role", "browser");

    return stub.fetch(
      new Request(
        `https://do.internal/ws?afterSeq=${encodeURIComponent(url.searchParams.get("afterSeq") ?? "0")}`,
        {
          method: "GET",
          headers: forwardHeaders,
        },
      ),
    );
  });

  // GitHub Actions OIDC authenticated Runner WebSocket Upgrade -> DO internal binding (Spec §11.3)
  // NOTE: Separate auth path from Cloudflare Access; NEVER accepts browser auth!
  app.get("/ws/runner/:issueNumber", issueParam, async (c) => {
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
      return c.text("Expected WebSocket upgrade", 426);
    }
    const { issueNumber } = c.req.valid("param");

    const bearer = extractBearerToken(c.req.raw);
    if (!bearer) {
      return c.json({ error: "missing_oidc_token" }, 401);
    }

    let claims;
    try {
      claims = await verifyGitHubOidcJwt(
        bearer,
        {
          audience: c.env.OIDC_AUDIENCE,
          centralRepoId: c.env.GITHUB_CENTRAL_REPO_ID,
          expectedWorkflowRef: buildExpectedWorkflowRef(c.env),
        },
        jwksCache,
        nowSec(),
      );
    } catch (err) {
      if (err instanceof AuthError) {
        return c.json({ error: err.code, message: err.message }, err.status);
      }
      return c.json({ error: "oidc_verification_failed" }, 401);
    }

    // Verify that the Worker actually dispatched this runId/attempt for THIS conversation!
    // Never trust a Runner-claimed conversation ID without DO authorization check (Spec §11.3).
    const stub = getConversationStub(c.env, issueNumber);
    const authzRes = await stub.fetch("https://do.internal/internal/authorize-runner", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        repositoryId: claims.repositoryId,
        runId: claims.runId,
        attempt: claims.attempt,
      }),
    });
    if (!authzRes.ok) {
      return c.json({ error: "runner_not_authorized_for_conversation" }, 403);
    }

    const forwardHeaders = new Headers(c.req.raw.headers);
    forwardHeaders.set("X-Socket-Role", "runner");
    forwardHeaders.set("X-Runner-Exp", String(claims.exp));
    forwardHeaders.set("X-Runner-Run-Id", String(claims.runId));
    forwardHeaders.set("X-Runner-Attempt", String(claims.attempt));

    return stub.fetch(
      new Request("https://do.internal/ws", {
        method: "GET",
        headers: forwardHeaders,
      }),
    );
  });

  // Fallback to static assets on Cloudflare Workers
  app.all("*", async (c) => {
    if (c.env.ASSETS) {
      const assetRes = await c.env.ASSETS.fetch(c.req.raw);
      const pathname = new URL(c.req.url).pathname;
      if (pathname.startsWith("/assets/")) {
        const headers = new Headers(assetRes.headers);
        headers.set("Access-Control-Allow-Origin", "*");
        return new Response(assetRes.body, {
          status: assetRes.status,
          statusText: assetRes.statusText,
          headers,
        });
      }
      return assetRes;
    }
    return c.text("Not Found", 404);
  });

  return app;
}

const defaultApp = createWorkerApp();

export default {
  fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> | Response {
    return defaultApp.fetch(request, env, ctx);
  },
};
