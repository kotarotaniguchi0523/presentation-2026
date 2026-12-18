import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { RouterClient } from "@orpc/server";
import type { ConversationCoordinator } from "../../src/session/conversation-do";
import { JwksCache } from "../../src/worker/auth";
import { createWorkerApp } from "../../src/worker/app";
import type { GitHubClient } from "../../src/worker/github";
import type { AppRouter, WorkerEnv } from "../../src/worker/orpc";
import type { ExportViewer } from "../../src/slides/export-html";
import { createFakeDoNamespace } from "./fake-do";

/** A stand-in for the viewer bundle the client build emits. */
export const TEST_EXPORT_VIEWER: ExportViewer = { js: "/* viewer */", css: ".deck {}" };

/**
 * Static assets as the client build serves them: the viewer bundle at /export-viewer.json and,
 * like `notFoundHandling: "single-page-application"`, index.html for any other path. Every
 * requested URL is recorded in `requested`.
 */
export function exportViewerAssets(viewer: unknown = TEST_EXPORT_VIEWER) {
  const requested: string[] = [];
  const assets = {
    async fetch(request: Request) {
      requested.push(request.url);
      return new URL(request.url).pathname === "/export-viewer.json"
        ? Response.json(viewer)
        : new Response("<!doctype html><div id=root></div>", {
            headers: { "Content-Type": "text/html" },
          });
    },
  } as unknown as Fetcher;
  return { assets, requested };
}

function b64u(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** An RS256 key pair that signs JWTs and publishes its public half as a JWK with `kid`. */
export async function createRsaSigner(kid: string) {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const publicJwk: JsonWebKey & { kid?: string; alg?: string; use?: string } = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    kid,
    alg: "RS256",
    use: "sig",
  };

  async function sign(payload: Record<string, unknown>): Promise<string> {
    const headerSeg = b64u(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
    const payloadSeg = b64u(JSON.stringify(payload));
    const sig = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      pair.privateKey,
      new TextEncoder().encode(`${headerSeg}.${payloadSeg}`),
    );
    return `${headerSeg}.${payloadSeg}.${b64u(new Uint8Array(sig))}`;
  }

  return { publicJwk, sign };
}

export const TEST_NOW = 1_750_000_000;
const ACCESS_TEAM_DOMAIN = "myteam.cloudflareaccess.com";
const ACCESS_AUD = "access-aud-1";

function accessClaims(email = "owner@example.com", now = TEST_NOW) {
  return {
    iss: `https://${ACCESS_TEAM_DOMAIN}`,
    aud: [ACCESS_AUD],
    sub: "user-1",
    email,
    exp: now + 600,
  };
}

/** A GitHub client whose every call succeeds with a plausible answer and is recorded. */
function createMockGitHub(overrides: Partial<GitHubClient> = {}) {
  const calls = {
    dispatches: [] as Parameters<GitHubClient["dispatchWorkflow"]>[0][],
    cancelled: [] as number[],
    savedArtifacts: [] as Parameters<GitHubClient["saveIssueArtifact"]>[0][],
  };
  const github: GitHubClient = {
    async listConversationIssues() {
      return [];
    },
    async createConversationIssue({ title }) {
      return {
        issueNumber: 12,
        title,
        htmlUrl: "https://github.com/owner/central/issues/12",
        state: "open",
        updatedAt: new Date(TEST_NOW * 1000).toISOString(),
      };
    },
    async dispatchWorkflow(params) {
      calls.dispatches.push(params);
      return { repositoryId: "999888", runId: 7000 + calls.dispatches.length, attempt: 1 };
    },
    async getWorkflowRun(runId) {
      return { runId, attempt: 1, status: "in_progress", conclusion: null, htmlUrl: "" };
    },
    async cancelWorkflowRun(runId) {
      // Recorded once the (simulated) GitHub call completes, a task later
      await new Promise((resolve) => setTimeout(resolve, 0));
      calls.cancelled.push(runId);
    },
    async saveIssueArtifact(params) {
      calls.savedArtifacts.push(params);
      return {
        supported: true,
        artifactId: `art-${calls.savedArtifacts.length}`,
        htmlUrl: `https://github.com/owner/central/issues/${params.issueNumber}#artifact`,
        fallbackRequired: false,
      };
    },
    async listRunArtifacts() {
      return [];
    },
    ...overrides,
  };
  return { github, calls };
}

function createTestEnv(overrides: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    CONVERSATION_SESSION: createFakeDoNamespace().namespace,
    GITHUB_TOKEN: ["ghp", "test", "token"].join("_"),
    GITHUB_CENTRAL_REPO_ID: "999888",
    GITHUB_CENTRAL_OWNER: "owner",
    GITHUB_CENTRAL_REPO: "central",
    GITHUB_WORKFLOW_FILE: "agent.lock.yml",
    GITHUB_WORKFLOW_REF: "main",
    ALLOWED_TARGET_REPOS: "owner/repo-alpha,owner/repo-beta",
    OIDC_AUDIENCE: "https://agent.example.workers.dev",
    CF_ACCESS_TEAM_DOMAIN: ACCESS_TEAM_DOMAIN,
    CF_ACCESS_AUD: ACCESS_AUD,
    ...overrides,
  };
}

/**
 * The Worker app wired to an in-memory DO namespace, a recording GitHub mock and a JWKS that
 * trusts `access` (Cloudflare Access) and `oidc` (GitHub Actions) signers.
 */
export async function createWorkerHarness(
  options: {
    github?: Partial<GitHubClient>;
    env?: Partial<WorkerEnv>;
    /** The Worker's clock; "system" leaves createWorkerApp's own default in place. */
    clock?: (() => number) | "system";
  } = {},
) {
  const now = options.clock === "system" ? Math.floor(Date.now() / 1000) : TEST_NOW;
  const [access, oidc] = await Promise.all([
    createRsaSigner("k-access"),
    createRsaSigner("k-oidc"),
  ]);
  const jwksCache = new JwksCache(async (url) => {
    const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    return Response.json({
      keys: [href.includes("access/certs") ? access.publicJwk : oidc.publicJwk],
    });
  });
  const { github, calls } = createMockGitHub(options.github);
  const socketRequests: Request[] = [];
  const durableObjects = createFakeDoNamespace((request) => {
    socketRequests.push(request);
    return new Response(null, { status: 204 });
  });
  const env = createTestEnv({ CONVERSATION_SESSION: durableObjects.namespace, ...options.env });
  const app = createWorkerApp({
    jwksCache,
    githubFactory: () => github,
    nowSec: options.clock === "system" ? undefined : (options.clock ?? (() => now)),
  });
  const accessJwt = await access.sign(accessClaims("owner@example.com", now));
  const fetchApp = async (request: Request) => app.fetch(request, env);
  const rpcStatuses: number[] = [];
  const rpc = (headers?: Record<string, string>): RouterClient<AppRouter> =>
    createORPCClient(
      new RPCLink({
        origin: "https://agent.example.workers.dev",
        url: "/rpc",
        headers,
        fetch: async (url, init) => {
          const response = await fetchApp(new Request(url, init));
          rpcStatuses.push(response.status);
          return response;
        },
      }),
    );
  return {
    app,
    env,
    calls,
    /** Upgrade requests the Worker handed to the DO. */
    socketRequests,
    access,
    oidc,
    accessJwt,
    fetch: fetchApp,
    /** HTTP status of every RPC response, oldest first (oRPC v2 errors carry a code, not a status). */
    rpcStatuses,
    client: rpc({ "Cf-Access-Jwt-Assertion": accessJwt }),
    anonymousClient: rpc(),
    /** The coordinator behind `issueNumber`, called directly (synchronously). */
    conversation: (issueNumber: number): ConversationCoordinator =>
      durableObjects.coordinator(`${env.GITHUB_CENTRAL_REPO_ID}:${issueNumber}`),
  };
}
