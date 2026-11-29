import { describe, expect, it } from "vite-plus/test";
import { JwksCache, verifyCloudflareAccessJwt, verifyGitHubOidcJwt } from "../src/worker/auth";
import { buildAwContextPayload } from "../src/worker/github";
import { TEST_NOW, createRsaSigner, createWorkerHarness } from "./helpers/worker";

describe("Worker JWT verification", () => {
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
});

describe("Worker: Access auth, repo allowlist, dispatch lifecycle and runner sockets", () => {
  const OIDC_BASE = {
    iss: "https://token.actions.githubusercontent.com",
    aud: "https://agent.example.workers.dev",
    sub: "repo:owner/central:ref:refs/heads/main",
    repository_id: "999888",
    workflow_ref: "owner/central/.github/workflows/agent.lock.yml@refs/heads/main",
    run_attempt: "1",
    exp: TEST_NOW + 300,
  };

  it("rejects unauthenticated RPC, socket and export calls, and no longer serves the legacy REST routes", async () => {
    const h = await createWorkerHarness();
    const anonymous = await h.fetch(
      new Request("https://agent.example.workers.dev/rpc/config/get", { method: "POST" }),
    );
    expect(anonymous.status).toBe(401);
    await expect(h.anonymousClient.config.get()).rejects.toMatchObject({ status: 401 });
    const socket = await h.fetch(
      new Request("https://agent.example.workers.dev/ws/browser/12", {
        headers: { Upgrade: "websocket" },
      }),
    );
    expect(socket.status).toBe(401);

    const authed = { "Cf-Access-Jwt-Assertion": h.accessJwt };
    for (const [method, path] of [
      ["GET", "/api/config"],
      ["GET", "/api/conversations"],
      ["POST", "/api/conversations"],
      ["GET", "/api/conversations/12"],
      ["POST", "/api/conversations/12/continue"],
    ] as const) {
      const res = await h.fetch(
        new Request(`https://agent.example.workers.dev${path}`, { method, headers: authed }),
      );
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    const health = await h.fetch(new Request("https://agent.example.workers.dev/api/health"));
    expect(await health.json()).toEqual({ ok: true });
  });

  it("enforces the target repo allowlist before creating an issue or dispatching", async () => {
    const h = await createWorkerHarness();
    await expect(
      h.client.conversations.create({
        title: "Secret Audit",
        prompt: "Compare repos",
        messageId: "m-bad",
        targetRepos: ["owner/repo-alpha", "owner/unauthorized-repo"],
      }),
    ).rejects.toMatchObject({
      status: 403,
      data: { error: "disallowed_target_repos", rejected: ["owner/unauthorized-repo"] },
    });
    expect(h.calls.dispatches).toHaveLength(0);

    // Cross-repo request with 2 permitted repos succeeds (Spec §15 Phase 3 & §16), duplicates folded
    const created = await h.client.conversations.create({
      title: "Cross Repo Comparison",
      prompt: "Compare repo-alpha and repo-beta",
      messageId: "m-1",
      targetRepos: ["owner/repo-alpha", "Owner/Repo-Beta ", "owner/repo-alpha"],
    });
    expect(created.state).toMatchObject({
      status: "dispatching",
      activeRun: { runId: 7001, attempt: 1 },
      targetRepos: ["owner/repo-alpha", "Owner/Repo-Beta"],
    });
    expect(h.calls.dispatches).toEqual([
      {
        issueNumber: 12,
        prompt: "Compare repo-alpha and repo-beta",
        targetRepos: ["owner/repo-alpha", "Owner/Repo-Beta"],
        continuationRunId: undefined,
        workerWsUrl: "wss://agent.example.workers.dev/ws/runner/12",
      },
    ]);
  });

  it("rejects a second dispatch while a run is active without starting a workflow, then continues from the checkpoint", async () => {
    let runStatus: { status: string; conclusion: string | null } = {
      status: "in_progress",
      conclusion: null,
    };
    const h = await createWorkerHarness({
      github: {
        async getWorkflowRun(runId) {
          return { runId, attempt: 1, htmlUrl: "", ...runStatus };
        },
      },
    });
    await h.client.conversations.create({ title: "T", prompt: "first", messageId: "m-1" });

    await expect(
      h.client.conversations.continue({ issueNumber: 12, prompt: "again", messageId: "m-2" }),
    ).rejects.toMatchObject({ status: 409, data: { error: "run_already_active" } });
    expect(h.calls.dispatches).toHaveLength(1);
    expect((await h.client.conversations.reconcile({ issueNumber: 12 })).state.status).toBe(
      "dispatching",
    );

    // Forced runner crash recovery: GitHub reports the run completed with conclusion=failure
    runStatus = { status: "completed", conclusion: "failure" };
    const reconciled = await h.client.conversations.reconcile({ issueNumber: 12 });
    expect(reconciled.state).toMatchObject({ status: "failed", activeRun: null });

    // Continuing dispatches a fresh run; a failed run left no checkpoint to continue from
    const continued = await h.client.conversations.continue({
      issueNumber: 12,
      prompt: "again",
      messageId: "m-3",
    });
    expect(continued.state.activeRun?.runId).toBe(7002);
    expect(h.calls.dispatches.at(-1)).toMatchObject({
      prompt: "again",
      continuationRunId: undefined,
    });
  });

  it("passes the last checkpoint run when continuing after a successful run", async () => {
    const h = await createWorkerHarness({
      github: {
        async getWorkflowRun(runId) {
          return { runId, attempt: 1, status: "completed", conclusion: "success", htmlUrl: "" };
        },
      },
    });
    await h.client.conversations.create({ title: "T", prompt: "first", messageId: "m-1" });
    // The runner reported a saved session before exiting
    const coord = h.conversation(12);
    const runner = {
      send() {},
      close() {},
      serializeAttachment() {},
      deserializeAttachment: () => attachment,
    };
    const attachment = { role: "runner" as const, connectedAt: "", runId: 7001, attempt: 1 };
    coord.attachSocket(runner, attachment);
    coord.handleWebSocketMessage(
      runner,
      JSON.stringify({
        type: "runner.complete",
        runId: 7001,
        attempt: 1,
        exitCode: 0,
        sessionSaved: true,
      }),
    );

    await h.client.conversations.continue({ issueNumber: 12, prompt: "refine", messageId: "m-2" });
    expect(h.calls.dispatches.at(-1)).toMatchObject({
      continuationRunId: 7001,
      targetRepos: [],
    });
  });

  it("releases the reservation when the workflow dispatch call fails", async () => {
    let failDispatch = true;
    const h = await createWorkerHarness({
      github: {
        async dispatchWorkflow() {
          if (failDispatch) throw new Error("GitHub 502");
          return { repositoryId: "999888", runId: 42, attempt: 1 };
        },
      },
    });
    await expect(
      h.client.conversations.create({ title: "T", prompt: "p", messageId: "m-1" }),
    ).rejects.toMatchObject({ status: 500 });
    expect((await h.client.conversations.reconcile({ issueNumber: 12 })).state.status).toBe("idle");

    failDispatch = false;
    const retried = await h.client.conversations.continue({
      issueNumber: 12,
      prompt: "p",
      messageId: "m-2",
    });
    expect(retried.state.activeRun?.runId).toBe(42);
  });

  it("cancels the workflow it just started when the dispatch was cancelled meanwhile", async () => {
    let harness!: Awaited<ReturnType<typeof createWorkerHarness>>;
    harness = await createWorkerHarness({
      github: {
        async dispatchWorkflow() {
          // The user presses "Run停止" while GitHub is still answering the dispatch
          await harness.client.conversations.cancel({ issueNumber: 12 });
          return { repositoryId: "999888", runId: 4242, attempt: 1 };
        },
      },
    });
    await expect(
      harness.client.conversations.create({ title: "T", prompt: "p", messageId: "m-1" }),
    ).rejects.toMatchObject({ status: 409, data: { error: "dispatch_cancelled" } });
    expect(harness.calls.cancelled).toEqual([4242]);
    expect((await harness.client.conversations.reconcile({ issueNumber: 12 })).state).toMatchObject(
      {
        status: "cancelled",
        activeRun: null,
      },
    );
  });

  it("cancels the started workflow when attaching it to the conversation fails", async () => {
    const h = await createWorkerHarness();
    const coord = h.conversation(12);
    coord.init({
      repositoryId: "999888",
      issueNumber: 12,
      issueUrl: null,
      title: "T",
      targetRepos: [],
    });
    coord.registerDispatchedRun = () => {
      throw new Error("DO unavailable");
    };
    await expect(
      h.client.conversations.continue({ issueNumber: 12, prompt: "p", messageId: "m-1" }),
    ).rejects.toBeDefined();
    expect(h.calls.cancelled).toEqual([7001]);
  });

  it("cancels the GitHub run and marks the conversation cancelled", async () => {
    const h = await createWorkerHarness();
    await h.client.conversations.create({ title: "T", prompt: "p", messageId: "m-1" });
    const res = await h.client.conversations.cancel({ issueNumber: 12 });
    expect(h.calls.cancelled).toEqual([7001]);
    expect(res.state).toMatchObject({ status: "cancelled", activeRun: null });
    await expect(h.client.conversations.cancel({ issueNumber: 99 })).rejects.toMatchObject({
      status: 404,
    });
  });

  it("only upgrades runner sockets for the active run, forwarding just the verified claims", async () => {
    const h = await createWorkerHarness();
    await h.client.conversations.create({ title: "T", prompt: "p", messageId: "m-1" });
    const connect = (runId: string, extra: Record<string, string> = {}) =>
      h.oidc.sign({ ...OIDC_BASE, run_id: runId }).then((token) =>
        h.fetch(
          new Request("https://agent.example.workers.dev/ws/runner/12", {
            headers: { Upgrade: "websocket", Authorization: `Bearer ${token}`, ...extra },
          }),
        ),
      );

    expect((await connect("999999")).status).toBe(403);
    expect(h.socketRequests).toHaveLength(0);

    const ok = await connect("7001", { "X-Runner-Run-Id": "1", "X-Socket-Role": "browser" });
    expect(ok.status).toBe(204);
    const forwarded = h.socketRequests[0]!;
    expect(new URL(forwarded.url).pathname).toBe("/ws");
    expect(Object.fromEntries(forwarded.headers)).toEqual({
      upgrade: "websocket",
      "x-socket-role": "runner",
      "x-runner-exp": String(OIDC_BASE.exp),
      "x-runner-run-id": "7001",
      "x-runner-attempt": "1",
    });

    const noToken = await h.fetch(
      new Request("https://agent.example.workers.dev/ws/runner/12", {
        headers: { Upgrade: "websocket" },
      }),
    );
    expect(noToken.status).toBe(401);
    const notUpgrade = await h.fetch(new Request("https://agent.example.workers.dev/ws/runner/12"));
    expect(notUpgrade.status).toBe(426);
    const badIssue = await h.fetch(
      new Request("https://agent.example.workers.dev/ws/runner/012", {
        headers: { Upgrade: "websocket" },
      }),
    );
    expect(badIssue.status).toBe(400);
  });

  it("forwards browser sockets with the resume position and nothing the client made up", async () => {
    const h = await createWorkerHarness();
    const res = await h.fetch(
      new Request("https://agent.example.workers.dev/ws/browser/12?afterSeq=41", {
        headers: {
          Upgrade: "websocket",
          "Cf-Access-Jwt-Assertion": h.accessJwt,
          "X-Socket-Role": "runner",
          "X-Runner-Run-Id": "7001",
        },
      }),
    );
    expect(res.status).toBe(204);
    const forwarded = h.socketRequests[0]!;
    expect(new URL(forwarded.url).search).toBe("?afterSeq=41");
    expect(Object.fromEntries(forwarded.headers)).toEqual({
      upgrade: "websocket",
      "x-socket-role": "browser",
    });
  });
});

describe("buildAwContextPayload", () => {
  it("always sends an explicit aw_context and adds continuation_run_id only when continuing", () => {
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
  });
});
