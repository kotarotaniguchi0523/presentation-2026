import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { RouterClient } from "@orpc/server";
import { describe, expect, it } from "vite-plus/test";
import { JwksCache, verifyCloudflareAccessJwt, verifyGitHubOidcJwt } from "../src/worker/auth";
import { buildAwContextPayload, type GitHubClient } from "../src/worker/github";
import { createWorkerApp, type WorkerEnv } from "../src/worker/app";
import type { AppRouter } from "../src/worker/orpc";
import { createFakeDoNamespace } from "./helpers/fake-do";

function b64u(input: Uint8Array | string): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

async function createRsaSigner(kid: string) {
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
  const publicJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey & {
    kid?: string;
    alg?: string;
    use?: string;
  };
  publicJwk.kid = kid;
  publicJwk.alg = "RS256";
  publicJwk.use = "sig";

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

describe("Phase 1 & 3: Worker JWT auth, repo allowlist, aw_context dispatch, and Issue Artifacts", () => {
  it("verifies RS256 Cloudflare Access & GitHub OIDC JWTs and rejects forged/expired/wrong-repo/wrong-workflow tokens", async () => {
    const accessSigner = await createRsaSigner("access-key-1");
    const oidcSigner = await createRsaSigner("oidc-key-1");
    const rogueSigner = await createRsaSigner("access-key-1");
    const now = 1_750_000_000;

    const jwksCache = new JwksCache(async (url) => {
      const s = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (s.includes("access/certs")) {
        return Response.json({ keys: [accessSigner.publicJwk] });
      }
      if (s.includes("token.actions.githubusercontent.com")) {
        return Response.json({ keys: [oidcSigner.publicJwk] });
      }
      return new Response("not found", { status: 404 });
    });

    const validAccess = await accessSigner.sign({
      iss: "https://myteam.cloudflareaccess.com",
      aud: ["access-aud-1"],
      sub: "user-1",
      email: "owner@example.com",
      exp: now + 600,
    });
    const identity = await verifyCloudflareAccessJwt(
      validAccess,
      { teamDomain: "myteam.cloudflareaccess.com", audience: "access-aud-1" },
      jwksCache,
      now,
    );
    expect(identity.email).toBe("owner@example.com");

    // Forged signature rejected
    const forgedAccess = await rogueSigner.sign({
      iss: "https://myteam.cloudflareaccess.com",
      aud: ["access-aud-1"],
      sub: "attacker",
      exp: now + 600,
    });
    await expect(
      verifyCloudflareAccessJwt(
        forgedAccess,
        { teamDomain: "myteam.cloudflareaccess.com", audience: "access-aud-1" },
        jwksCache,
        now,
      ),
    ).rejects.toThrow(/signature/i);

    // Expired Access JWT rejected
    const expiredAccess = await accessSigner.sign({
      iss: "https://myteam.cloudflareaccess.com",
      aud: ["access-aud-1"],
      sub: "user-1",
      exp: now - 100,
    });
    await expect(
      verifyCloudflareAccessJwt(
        expiredAccess,
        { teamDomain: "myteam.cloudflareaccess.com", audience: "access-aud-1" },
        jwksCache,
        now,
      ),
    ).rejects.toThrow(/expired/i);

    // Valid GitHub OIDC JWT
    const oidcConfig = {
      audience: "https://agent.example.workers.dev",
      centralRepoId: "999888",
      expectedWorkflowRef: "owner/central/.github/workflows/agent.lock.yml@refs/heads/main",
    };
    const validOidc = await oidcSigner.sign({
      iss: "https://token.actions.githubusercontent.com",
      aud: "https://agent.example.workers.dev",
      sub: "repo:owner/central:ref:refs/heads/main",
      repository_id: "999888",
      workflow_ref: "owner/central/.github/workflows/agent.lock.yml@refs/heads/main",
      run_id: "555001",
      run_attempt: "2",
      exp: now + 300,
    });
    const claims = await verifyGitHubOidcJwt(validOidc, oidcConfig, jwksCache, now);
    expect(claims.runId).toBe(555001);
    expect(claims.attempt).toBe(2);

    // Wrong repository_id rejected (403)
    const wrongRepoOidc = await oidcSigner.sign({
      iss: "https://token.actions.githubusercontent.com",
      aud: "https://agent.example.workers.dev",
      sub: "repo:other/repo:ref:refs/heads/main",
      repository_id: "111222",
      workflow_ref: "owner/central/.github/workflows/agent.lock.yml@refs/heads/main",
      run_id: "555001",
      run_attempt: "1",
      exp: now + 300,
    });
    await expect(verifyGitHubOidcJwt(wrongRepoOidc, oidcConfig, jwksCache, now)).rejects.toThrow(
      /repository_id/i,
    );

    // Wrong workflow_ref rejected (403)
    const wrongWfOidc = await oidcSigner.sign({
      iss: "https://token.actions.githubusercontent.com",
      aud: "https://agent.example.workers.dev",
      sub: "repo:owner/central:ref:refs/heads/evil",
      repository_id: "999888",
      workflow_ref: "owner/central/.github/workflows/other.yml@refs/heads/main",
      run_id: "555001",
      run_attempt: "1",
      exp: now + 300,
    });
    await expect(verifyGitHubOidcJwt(wrongWfOidc, oidcConfig, jwksCache, now)).rejects.toThrow(
      /workflow_ref/i,
    );
  });

  it("enforces Access auth, target repo allowlist (2 allowed repos vs rejected), explicit aw_context, and runner conversation isolation", async () => {
    const accessSigner = await createRsaSigner("k-access");
    const oidcSigner = await createRsaSigner("k-oidc");
    const now = 1_750_000_000;

    const jwksCache = new JwksCache(async (url) => {
      const s = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
      if (s.includes("access/certs")) return Response.json({ keys: [accessSigner.publicJwk] });
      return Response.json({ keys: [oidcSigner.publicJwk] });
    });

    const dispatches: Array<{
      issueNumber: number;
      targetRepos: string[];
      continuationRunId?: number;
    }> = [];
    const savedArtifacts: Array<{ issueNumber: number; name: string; type: string }> = [];

    const mockGitHub: GitHubClient = {
      async listConversationIssues() {
        return [];
      },
      async createConversationIssue({ title }) {
        return {
          issueNumber: 12,
          title,
          htmlUrl: "https://github.com/owner/central/issues/12",
          state: "open",
          updatedAt: new Date(now * 1000).toISOString(),
        };
      },
      async dispatchWorkflow(params) {
        dispatches.push({
          issueNumber: params.issueNumber,
          targetRepos: params.targetRepos,
          continuationRunId: params.continuationRunId,
        });
        return {
          repositoryId: "999888",
          runId: 7000 + dispatches.length,
          attempt: 1,
        };
      },
      async getWorkflowRun(runId) {
        return {
          runId,
          attempt: 1,
          status: runCompletedExternally ? "completed" : "in_progress",
          conclusion: runCompletedExternally ? "failure" : null,
          htmlUrl: `https://github.com/owner/central/actions/runs/${runId}`,
        };
      },
      async cancelWorkflowRun() {},
      async saveIssueArtifact(params) {
        savedArtifacts.push({
          issueNumber: params.issueNumber,
          name: params.name,
          type: params.type,
        });
        if (issueArtifactsDisabled) {
          return { supported: false, artifactId: null, htmlUrl: null, fallbackRequired: true };
        }
        return {
          supported: true,
          artifactId: "art-100",
          htmlUrl: `https://github.com/owner/central/issues/${params.issueNumber}#artifact-100`,
          fallbackRequired: false,
        };
      },
      async listRunArtifacts(runId) {
        return [
          {
            id: "actions-art-55",
            name: `slide-source-run-${runId}`,
            expired: false,
            archiveDownloadUrl: `https://api.github.com/repos/owner/central/actions/artifacts/55/zip`,
          },
        ];
      },
    };

    let runCompletedExternally = false;
    const issueArtifactsDisabled = false;

    const ns = createFakeDoNamespace();
    const env: WorkerEnv = {
      CONVERSATION_SESSION: ns,
      GITHUB_TOKEN: ["ghp", "test", "token"].join("_"),
      GITHUB_CENTRAL_REPO_ID: "999888",
      GITHUB_CENTRAL_OWNER: "owner",
      GITHUB_CENTRAL_REPO: "central",
      GITHUB_WORKFLOW_FILE: "agent.lock.yml",
      GITHUB_WORKFLOW_REF: "main",
      ALLOWED_TARGET_REPOS: "owner/repo-alpha,owner/repo-beta",
      OIDC_AUDIENCE: "https://agent.example.workers.dev",
      CF_ACCESS_TEAM_DOMAIN: "myteam.cloudflareaccess.com",
      CF_ACCESS_AUD: "access-aud-1",
    };

    const app = createWorkerApp({
      jwksCache,
      githubFactory: () => mockGitHub,
      nowSec: () => now,
    });

    const rpcClient = (headers?: Record<string, string>): RouterClient<AppRouter> =>
      createORPCClient(
        new RPCLink({
          url: "https://agent.example.workers.dev/rpc",
          headers,
          fetch: async (request) => app.fetch(request, env),
        }),
      );

    // 1. Unauthenticated browser request rejected (401)
    const unauth = await app.fetch(
      new Request("https://agent.example.workers.dev/rpc/config/get", { method: "POST" }),
      env,
    );
    expect(unauth.status).toBe(401);

    // Legacy REST routes are gone; only health and export stay under /api
    const legacy = await app.fetch(
      new Request("https://agent.example.workers.dev/api/conversations/12/reconcile", {
        method: "POST",
      }),
      env,
    );
    expect(legacy.status).toBe(401);

    const accessJwt = await accessSigner.sign({
      iss: "https://myteam.cloudflareaccess.com",
      aud: ["access-aud-1"],
      sub: "user-1",
      email: "owner@example.com",
      exp: now + 600,
    });
    const client = rpcClient({ "Cf-Access-Jwt-Assertion": accessJwt });

    // 2. Disallowed repository rejected (403) before any workflow is dispatched
    await expect(
      client.conversations.create({
        title: "Secret Audit",
        prompt: "Compare repos",
        messageId: "m-bad",
        targetRepos: ["owner/repo-alpha", "owner/unauthorized-repo"],
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(dispatches).toHaveLength(0);

    // 3. Cross-repo request with 2 permitted repos succeeds (Spec §15 Phase 3 & §16)
    const created = await client.conversations.create({
      title: "Cross Repo Comparison",
      prompt: "Compare repo-alpha and repo-beta",
      messageId: "m-1",
      targetRepos: ["owner/repo-alpha", "owner/repo-beta"],
    });
    expect(created.state.status).toBe("dispatching");
    expect(dispatches[0]?.targetRepos).toEqual(["owner/repo-alpha", "owner/repo-beta"]);
    expect(dispatches[0]?.continuationRunId).toBeUndefined();

    // A second dispatch while the first run is active is rejected WITHOUT starting a workflow
    await expect(
      client.conversations.continue({ issueNumber: 12, prompt: "again", messageId: "m-2" }),
    ).rejects.toMatchObject({ status: 409 });
    expect(dispatches).toHaveLength(1);

    // Verify explicit aw_context behavior
    expect(JSON.parse(buildAwContextPayload({ issueNumber: 12 }))).toEqual({
      caller: "gh-aw-generative-agent",
      conversation_issue: 12,
    });
    expect(JSON.parse(buildAwContextPayload({ issueNumber: 12, continuationRunId: 7001 }))).toEqual(
      {
        caller: "gh-aw-generative-agent",
        conversation_issue: 12,
        continuation_run_id: 7001,
      },
    );

    // 4. Runner OIDC token for wrong runId cannot connect to conversation #12 (403)
    const wrongRunOidc = await oidcSigner.sign({
      iss: "https://token.actions.githubusercontent.com",
      aud: "https://agent.example.workers.dev",
      sub: "repo:owner/central:ref:refs/heads/main",
      repository_id: "999888",
      workflow_ref: "owner/central/.github/workflows/agent.lock.yml@refs/heads/main",
      run_id: "999999",
      run_attempt: "1",
      exp: now + 300,
    });
    const wrongRunnerWs = await app.fetch(
      new Request("https://agent.example.workers.dev/ws/runner/12", {
        headers: {
          Upgrade: "websocket",
          Authorization: `Bearer ${wrongRunOidc}`,
        },
      }),
      env,
    );
    expect(wrongRunnerWs.status).toBe(403);

    // 5. Forced runner crash recovery: GitHub reports run completed with conclusion=failure
    runCompletedExternally = true;
    const reconciled = await client.conversations.reconcile({ issueNumber: 12 });
    expect(reconciled.state.status).toBe("failed");
    expect(reconciled.state.activeRun).toBeNull();

    // Once settled, continuing dispatches a fresh run
    const continued = await client.conversations.continue({
      issueNumber: 12,
      prompt: "again",
      messageId: "m-3",
    });
    expect(continued.state.activeRun?.runId).toBe(7002);
    expect(dispatches).toHaveLength(2);
  });

  it("releases the dispatch reservation when the workflow dispatch call fails", async () => {
    const accessSigner = await createRsaSigner("k-access");
    const now = 1_750_000_000;
    const jwksCache = new JwksCache(async () => Response.json({ keys: [accessSigner.publicJwk] }));
    let failDispatch = true;
    const github = {
      async createConversationIssue({ title }: { title: string }) {
        return { issueNumber: 3, title, htmlUrl: null, state: "open", updatedAt: "" };
      },
      async dispatchWorkflow() {
        if (failDispatch) throw new Error("GitHub 502");
        return { repositoryId: "1", runId: 42, attempt: 1 };
      },
      async getWorkflowRun(runId: number) {
        return { runId, attempt: 1, status: "in_progress", conclusion: null, htmlUrl: "" };
      },
    } as unknown as GitHubClient;
    const env = {
      CONVERSATION_SESSION: createFakeDoNamespace(),
      GITHUB_CENTRAL_REPO_ID: "1",
      ALLOWED_TARGET_REPOS: "",
      CF_ACCESS_TEAM_DOMAIN: "myteam.cloudflareaccess.com",
      CF_ACCESS_AUD: "aud",
    } as WorkerEnv;
    const app = createWorkerApp({ jwksCache, githubFactory: () => github, nowSec: () => now });
    const token = await accessSigner.sign({
      iss: "https://myteam.cloudflareaccess.com",
      aud: ["aud"],
      sub: "u",
      email: "u@example.com",
      exp: now + 600,
    });
    const client: RouterClient<AppRouter> = createORPCClient(
      new RPCLink({
        url: "https://agent.example/rpc",
        headers: { "Cf-Access-Jwt-Assertion": token },
        fetch: async (request) => app.fetch(request, env),
      }),
    );

    await expect(
      client.conversations.create({ title: "T", prompt: "p", messageId: "m-1" }),
    ).rejects.toBeDefined();
    const afterFailure = await client.conversations.reconcile({ issueNumber: 3 });
    expect(afterFailure.state.status).toBe("idle");

    failDispatch = false;
    const retried = await client.conversations.continue({
      issueNumber: 3,
      prompt: "p",
      messageId: "m-2",
    });
    expect(retried.state.activeRun?.runId).toBe(42);
  });
});
