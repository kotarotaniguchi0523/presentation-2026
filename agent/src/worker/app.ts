import { RPCHandler } from "@orpc/server/fetch";
import { Hono, type Context } from "hono";
import * as v from "valibot";
import {
  PositiveNumericStringSchema,
  RPC_PREFIX,
  SESSION_BYTES_HEADER,
  SESSION_FORMAT_HEADER,
  SESSION_SHA256_HEADER,
} from "../protocol";
import {
  RUNNER_ATTEMPT_HEADER,
  RUNNER_REPOSITORY_ID_HEADER,
  RUNNER_RUN_ID_HEADER,
} from "../session/conversation-do";
import {
  AuthError,
  JwksCache,
  extractAccessJwtFromRequest,
  extractBearerToken,
  verifyCloudflareAccessJwt,
  verifyGitHubOidcJwt,
  type AccessIdentity,
} from "./auth";
import { buildHtmlExport } from "./export-viewer";
import { createGitHubClient, type GitHubClient } from "./github";
import { appRouter, getConversationStub, type WorkerEnv } from "./orpc";

type AppEnv = { Bindings: WorkerEnv; Variables: { user: AccessIdentity } };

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

/**
 * The 410 a tab from before the oRPC v2 deploy gets on its old /rpc path (see RPC_PREFIX), in the
 * error body oRPC 1.x reads ({ json: ORPCErrorJSON }) so it shows the message. Remove once no such
 * tab can still be open, i.e. after the next deploy.
 */
const OUTDATED_CLIENT_ERROR = {
  defined: false,
  code: "CLIENT_OUTDATED",
  status: 410,
  message: "Slide Agent が更新されました。ページを再読み込みしてください。",
  data: {},
} as const;

export function createWorkerApp(deps: WorkerDependencies = {}) {
  const jwksCache = deps.jwksCache ?? new JwksCache();
  // Without an injected clock the verifiers read the system clock themselves.
  const nowSec = () => deps.nowSec?.();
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
  const app = new Hono<AppEnv>();

  // Hono only routes Error instances here (anything else is rethrown), and oRPC answers its own.
  app.onError((err, c) => c.json({ error: "internal_error", message: err.message }, 502));

  app.get("/api/health", (c) => c.json({ ok: true }));

  // Cloudflare Access authentication middleware (header/cookie only; NEVER consumes request body before oRPC!)
  const requireHumanAccess = async (c: Context<AppEnv>, next: () => Promise<void>) => {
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

  app.use("/rpc/*", requireHumanAccess);
  app.use("/api/conversations/*", requireHumanAccess);
  app.use("/ws/browser/*", requireHumanAccess);

  // Official oRPC Hono Adapter mount:
  // - No prior middleware reads request body (avoids Body Already Used)
  // - Returns via c.newResponse(response.body, response) to preserve Hono headers/middleware
  app.use("/rpc/*", async (c) => {
    if (!c.req.path.startsWith(`${RPC_PREFIX}/`)) {
      return c.json({ json: OUTDATED_CLIENT_ERROR }, OUTDATED_CLIENT_ERROR.status);
    }
    const { matched, response } = await rpcHandler.handle(c.req.raw, {
      prefix: RPC_PREFIX,
      context: { env: c.env, user: c.get("user"), requestUrl: c.req.url, getGitHub },
    });
    if (matched) {
      return c.newResponse(response.body, response);
    }
    // Not the SPA fallback below, which would answer an unknown procedure with index.html.
    return c.json({ error: "not_found", message: "Unknown RPC procedure" }, 404);
  });

  // Binary / HTML export routes stay in Hono for direct Content-Disposition & CSP headers
  app.get("/api/conversations/:issueNumber/export/:format", async (c) => {
    const issueParsed = v.safeParse(PositiveNumericStringSchema, c.req.param("issueNumber"));
    const format = c.req.param("format");
    if (!issueParsed.success || (format !== "html" && format !== "jsx")) {
      return c.json({ error: "invalid_export_request" }, 400);
    }
    const issueNumber = issueParsed.output;
    const snapshot = await getConversationStub(c.env, issueNumber).getSnapshot();
    if (!snapshot) return c.json({ error: "conversation_not_found" }, 404);
    const { state, jsx } = snapshot;

    if (format === "jsx") {
      return new Response(jsx, {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Disposition": `attachment; filename="slides-issue-${issueNumber}-rev-${state.revision}.jsx"`,
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    const built = await buildHtmlExport(c.env, c.req.url, jsx);
    return new Response(built.html, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Disposition": `attachment; filename="slides-issue-${issueNumber}-rev-${state.revision}.html"`,
        "Content-Security-Policy": built.contentSecurityPolicy,
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  /** Shared opening checks for both socket routes: an upgrade request for a valid issue number. */
  const socketTarget = (c: Context<AppEnv>): number | Response => {
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
      return c.text("Expected WebSocket upgrade", 426);
    }
    const parsed = v.safeParse(PositiveNumericStringSchema, c.req.param("issueNumber"));
    return parsed.success ? parsed.output : c.json({ error: "invalid_issue_number" }, 400);
  };

  /**
   * Hand the upgrade to the conversation DO with ONLY the headers it reads, so nothing a client
   * sent (such as a forged X-Runner-* header) reaches it.
   */
  const forwardSocket = (
    env: WorkerEnv,
    issueNumber: number,
    path: string,
    headers: Record<string, string>,
  ): Promise<Response> =>
    getConversationStub(env, issueNumber).fetch(`https://do.internal${path}`, {
      headers: { Upgrade: "websocket", ...headers },
    });

  // Authenticated Browser WebSocket Upgrade -> DO WebSocket Hibernation (Spec §5.1, §11.1)
  app.get("/ws/browser/:issueNumber", async (c) => {
    const issueNumber = socketTarget(c);
    if (issueNumber instanceof Response) return issueNumber;
    const afterSeq = new URL(c.req.url).searchParams.get("afterSeq") ?? "0";
    return forwardSocket(c.env, issueNumber, `/ws?afterSeq=${encodeURIComponent(afterSeq)}`, {
      "X-Socket-Role": "browser",
    });
  });

  /** The run a request's GitHub Actions OIDC token speaks for, or the response refusing it. */
  const authenticateRunner = async (c: Context<AppEnv>) => {
    const bearer = extractBearerToken(c.req.raw);
    if (!bearer) return c.json({ error: "missing_oidc_token" }, 401);
    try {
      return await verifyGitHubOidcJwt(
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
  };

  // GitHub Actions OIDC authenticated Runner WebSocket Upgrade -> DO WebSocket Hibernation (Spec §11.3)
  app.get("/ws/runner/:issueNumber", async (c) => {
    const issueNumber = socketTarget(c);
    if (issueNumber instanceof Response) return issueNumber;
    const claims = await authenticateRunner(c);
    if (claims instanceof Response) return claims;

    // Answer a runner of another run with a plain 403 rather than an upgrade that closes at once;
    // attachSocket re-checks, since a new run may start between this call and the attach.
    const authorized = await getConversationStub(c.env, issueNumber).isActiveRun({
      repositoryId: claims.repositoryId,
      runId: claims.runId,
      attempt: claims.attempt,
    });
    if (!authorized) {
      return c.json({ error: "runner_not_authorized_for_conversation" }, 403);
    }

    return forwardSocket(c.env, issueNumber, "/ws", {
      "X-Socket-Role": "runner",
      "X-Runner-Exp": String(claims.exp),
      [RUNNER_RUN_ID_HEADER]: String(claims.runId),
      [RUNNER_ATTEMPT_HEADER]: String(claims.attempt),
    });
  });

  // The runner's Pi session checkpoint (restore, save, drop), under the runner socket's
  // path so it shares that route's place in front of Access. The body is streamed through to the
  // conversation DO untouched: on Workers Free the Worker has 10 ms of CPU, so it never reads,
  // hashes or decompresses it, and the DO checks the run is still the active one.
  app.on(["GET", "PUT", "DELETE"], "/ws/runner/:issueNumber/session", async (c) => {
    const parsed = v.safeParse(PositiveNumericStringSchema, c.req.param("issueNumber"));
    if (!parsed.success) return c.json({ error: "invalid_issue_number" }, 400);
    const claims = await authenticateRunner(c);
    if (claims instanceof Response) return claims;

    const headers: Record<string, string> = {
      [RUNNER_REPOSITORY_ID_HEADER]: claims.repositoryId,
      [RUNNER_RUN_ID_HEADER]: String(claims.runId),
      [RUNNER_ATTEMPT_HEADER]: String(claims.attempt),
    };
    for (const name of [SESSION_SHA256_HEADER, SESSION_BYTES_HEADER, SESSION_FORMAT_HEADER]) {
      const value = c.req.header(name);
      if (value !== undefined) headers[name] = value;
    }
    // Only a PUT has a body; `duplex` lets Node's fetch (tests) stream one as Workers do.
    return getConversationStub(c.env, parsed.output).fetch("https://do.internal/session", {
      method: c.req.method,
      headers,
      body: c.req.raw.body,
      duplex: "half",
    } as RequestInit);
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
        // `credentialless` keeps the frame embeddable in the cross-origin-isolated host (Moonshine
        // needs SharedArrayBuffer there) while letting slides show ordinary https images that send
        // no Cross-Origin-Resource-Policy header, which `require-corp` would block.
        headers.set("Cross-Origin-Embedder-Policy", "credentialless");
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
