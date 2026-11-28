import { call, ORPCError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { Hono } from "hono";
import * as v from "valibot";
import { PositiveNumericStringSchema, type SessionState } from "../protocol";
import { ConversationSessionDO } from "../session/conversation-do";
import { buildStaticSlideHtml } from "../slides/export-html";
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
import {
  appRouter,
  getConversationStub,
  parseAllowedRepos,
  validateRequestedTargetRepos,
  type OrpcContext,
  type WorkerEnv,
} from "./orpc";

export { ConversationSessionDO, parseAllowedRepos, validateRequestedTargetRepos };
export type { WorkerEnv };

export interface WorkerDependencies {
  jwksCache?: JwksCache;
  githubFactory?: (env: WorkerEnv) => GitHubClient;
  nowSec?: () => number;
}

function buildExpectedWorkflowRef(env: WorkerEnv): string {
  const ref = env.GITHUB_WORKFLOW_REF.startsWith("refs/")
    ? env.GITHUB_WORKFLOW_REF
    : `refs/heads/${env.GITHUB_WORKFLOW_REF}`;
  return `${env.GITHUB_CENTRAL_OWNER}/${env.GITHUB_CENTRAL_REPO}/.github/workflows/${env.GITHUB_WORKFLOW_FILE}@${ref}`;
}

function mapOrpcErrorToRestStatus(code: string): 400 | 401 | 403 | 404 | 409 | 500 {
  switch (code) {
    case "BAD_REQUEST":
    case "INPUT_VALIDATION_FAILED":
      return 400;
    case "UNAUTHORIZED":
      return 401;
    case "FORBIDDEN":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "CONFLICT":
      return 409;
    default:
      return 500;
  }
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

  const rpcHandler = new RPCHandler(appRouter);
  const app = new Hono<{ Bindings: WorkerEnv; Variables: { user: AccessIdentity } }>();

  app.onError((err, c) => {
    if (err instanceof ORPCError) {
      const data =
        typeof err.data === "object" && err.data !== null
          ? (err.data as Record<string, unknown>)
          : {};
      return c.json(
        {
          error: (data.error as string | undefined) ?? err.code.toLowerCase(),
          ...data,
          message: err.message,
        },
        mapOrpcErrorToRestStatus(err.code),
      );
    }
    const message = err instanceof Error ? err.message : "Unexpected worker error";
    return c.json({ error: "internal_error", message }, 502);
  });

  app.get("/api/health", (c) => c.json({ ok: true }));

  // Cloudflare Access authentication middleware (header/cookie only; NEVER consumes request body before oRPC!)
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

  const buildOrpcContext = (c: {
    env: WorkerEnv;
    get: (k: "user") => AccessIdentity;
    req: { url: string };
  }): OrpcContext => ({
    env: c.env,
    user: c.get("user"),
    requestUrl: c.req.url,
    getGitHub,
  });

  app.use("/rpc/*", requireHumanAccess);
  app.use("/api/config", requireHumanAccess);
  app.use("/api/conversations", requireHumanAccess);
  app.use("/api/conversations/*", requireHumanAccess);
  app.use("/ws/browser/*", requireHumanAccess);

  // Official oRPC Hono Adapter mount:
  // - No prior middleware reads request body (avoids Body Already Used)
  // - Returns via c.newResponse(response.body, response) to preserve Hono headers/middleware
  app.use("/rpc/*", async (c, next) => {
    const { matched, response } = await rpcHandler.handle(c.req.raw, {
      prefix: "/rpc",
      context: buildOrpcContext(c),
    });
    if (matched) {
      return c.newResponse(response.body, response);
    }
    await next();
  });

  // Thin REST compatibility routes delegating directly to oRPC procedures (single source of truth)
  app.get("/api/config", async (c) => {
    const out = await call(appRouter.config.get, undefined, { context: buildOrpcContext(c) });
    return c.json(out);
  });

  app.get("/api/conversations", async (c) => {
    const out = await call(appRouter.conversations.list, undefined, {
      context: buildOrpcContext(c),
    });
    return c.json(out);
  });

  app.post("/api/conversations", async (c) => {
    const raw = await c.req.json().catch(() => null);
    const out = await call(appRouter.conversations.create, raw as never, {
      context: buildOrpcContext(c),
    });
    return c.json(out, 201);
  });

  app.get("/api/conversations/:issueNumber", async (c) => {
    const parsed = v.safeParse(PositiveNumericStringSchema, c.req.param("issueNumber"));
    if (!parsed.success) return c.json({ error: "invalid_issue_number" }, 400);
    const out = await call(
      appRouter.conversations.get,
      { issueNumber: parsed.output },
      { context: buildOrpcContext(c) },
    );
    return c.json(out);
  });

  app.post("/api/conversations/:issueNumber/reconcile", async (c) => {
    const parsed = v.safeParse(PositiveNumericStringSchema, c.req.param("issueNumber"));
    if (!parsed.success) return c.json({ error: "invalid_issue_number" }, 400);
    const out = await call(
      appRouter.conversations.reconcile,
      { issueNumber: parsed.output },
      { context: buildOrpcContext(c) },
    );
    return c.json(out);
  });

  app.post("/api/conversations/:issueNumber/continue", async (c) => {
    const parsed = v.safeParse(PositiveNumericStringSchema, c.req.param("issueNumber"));
    if (!parsed.success) return c.json({ error: "invalid_issue_number" }, 400);
    const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const out = await call(
      appRouter.conversations.continue,
      { ...raw, issueNumber: parsed.output } as never,
      { context: buildOrpcContext(c) },
    );
    return c.json(out);
  });

  app.post("/api/conversations/:issueNumber/cancel", async (c) => {
    const parsed = v.safeParse(PositiveNumericStringSchema, c.req.param("issueNumber"));
    if (!parsed.success) return c.json({ error: "invalid_issue_number" }, 400);
    const out = await call(
      appRouter.conversations.cancel,
      { issueNumber: parsed.output },
      { context: buildOrpcContext(c) },
    );
    return c.json(out);
  });

  app.post("/api/conversations/:issueNumber/finalize", async (c) => {
    const parsed = v.safeParse(PositiveNumericStringSchema, c.req.param("issueNumber"));
    if (!parsed.success) return c.json({ error: "invalid_issue_number" }, 400);
    const out = await call(
      appRouter.conversations.finalize,
      { issueNumber: parsed.output },
      { context: buildOrpcContext(c) },
    );
    return c.json(out);
  });

  // Binary / HTML export routes stay in Hono for direct Content-Disposition & CSP headers
  app.get("/api/conversations/:issueNumber/export/:format", async (c) => {
    const issueParsed = v.safeParse(PositiveNumericStringSchema, c.req.param("issueNumber"));
    const format = c.req.param("format");
    if (!issueParsed.success || (format !== "html" && format !== "jsx")) {
      return c.json({ error: "invalid_export_request" }, 400);
    }
    const issueNumber = issueParsed.output;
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

  // Authenticated Browser WebSocket Upgrade -> DO WebSocket Hibernation (Spec §5.1, §11.1)
  app.get("/ws/browser/:issueNumber", async (c) => {
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
      return c.text("Expected WebSocket upgrade", 426);
    }
    const parsed = v.safeParse(PositiveNumericStringSchema, c.req.param("issueNumber"));
    if (!parsed.success) return c.json({ error: "invalid_issue_number" }, 400);

    const stub = getConversationStub(c.env, parsed.output);
    const url = new URL(c.req.url);
    const forwardHeaders = new Headers(c.req.raw.headers);
    forwardHeaders.set("X-Socket-Role", "browser");

    return stub.fetch(
      new Request(
        `https://do.internal/ws?afterSeq=${encodeURIComponent(url.searchParams.get("afterSeq") ?? "0")}`,
        { method: "GET", headers: forwardHeaders },
      ),
    );
  });

  // GitHub Actions OIDC authenticated Runner WebSocket Upgrade -> DO WebSocket Hibernation (Spec §11.3)
  app.get("/ws/runner/:issueNumber", async (c) => {
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
      return c.text("Expected WebSocket upgrade", 426);
    }
    const parsed = v.safeParse(PositiveNumericStringSchema, c.req.param("issueNumber"));
    if (!parsed.success) return c.json({ error: "invalid_issue_number" }, 400);

    const bearer = extractBearerToken(c.req.raw);
    if (!bearer) return c.json({ error: "missing_oidc_token" }, 401);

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

    const stub = getConversationStub(c.env, parsed.output);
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
      new Request("https://do.internal/ws", { method: "GET", headers: forwardHeaders }),
    );
  });

  // Static assets + SPA fallback with Cross-Origin Isolation headers for Moonshine WASM pthreads
  app.all("*", async (c) => {
    if (!c.env.ASSETS) {
      return c.text("Not Found", 404);
    }
    const url = new URL(c.req.url);
    const pathname = url.pathname;
    const isAsset = pathname.startsWith("/assets/");
    const isPreview = pathname === "/preview.html";

    const assetReq =
      isAsset || isPreview || pathname.includes(".")
        ? c.req.raw
        : new Request(new URL("/index.html", url.origin), {
            method: "GET",
            headers: c.req.raw.headers,
          });

    const assetRes = await c.env.ASSETS.fetch(assetReq);
    const headers = new Headers(assetRes.headers);

    if (isAsset || isPreview) {
      headers.set("Access-Control-Allow-Origin", "*");
      headers.set("Cross-Origin-Resource-Policy", "cross-origin");
      if (isPreview) {
        headers.set("Cross-Origin-Embedder-Policy", "require-corp");
      }
    } else {
      headers.set("Cross-Origin-Opener-Policy", "same-origin");
      headers.set("Cross-Origin-Embedder-Policy", "require-corp");
    }

    return new Response(assetRes.body, {
      status: assetRes.status,
      statusText: assetRes.statusText,
      headers,
    });
  });

  return app;
}

const defaultApp = createWorkerApp();

export default {
  fetch(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> | Response {
    return defaultApp.fetch(request, env, ctx);
  },
};
