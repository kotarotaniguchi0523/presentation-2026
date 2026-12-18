import { describe, expect, it, vi } from "vite-plus/test";
import { JwksCache, verifyCloudflareAccessJwt, verifyGitHubOidcJwt } from "../src/worker/auth";
import { buildAwContextPayload, createGitHubClient } from "../src/worker/github";
import {
  RPC_PREFIX,
  SESSION_BYTES_HEADER,
  SESSION_FORMAT,
  SESSION_FORMAT_HEADER,
  SESSION_SHA256_HEADER,
} from "../src/protocol";
import { putCheckpoint, runnerHeaders, sha256Hex } from "./helpers/fake-do";
import {
  TEST_NOW,
  createRsaSigner,
  createWorkerHarness,
  exportViewerAssets,
} from "./helpers/worker";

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
      new Request(`https://agent.example.workers.dev${RPC_PREFIX}/config/get`, { method: "POST" }),
    );
    expect(anonymous.status).toBe(401);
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
      code: "FORBIDDEN",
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
        // No instruction: it is queued in the DO for the runner, never a public workflow input
        issueNumber: 12,
        targetRepos: ["owner/repo-alpha", "Owner/Repo-Beta"],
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
    ).rejects.toMatchObject({ code: "CONFLICT", data: { error: "run_already_active" } });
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
    expect(h.calls.dispatches.at(-1)).toEqual({
      issueNumber: 12,
      targetRepos: [],
      workerWsUrl: "wss://agent.example.workers.dev/ws/runner/12",
    });
  });

  it("continues from the DO's checkpoint, and hands a run without one the deck instead", async () => {
    let conclusion = "success";
    const h = await createWorkerHarness({
      github: {
        async getWorkflowRun(runId) {
          return { runId, attempt: 1, status: "completed", conclusion, htmlUrl: "" };
        },
      },
    });
    await h.client.conversations.create({ title: "T", prompt: "first", messageId: "m-1" });
    const coord = h.conversation(12);
    const registered = vi.spyOn(coord, "registerDispatchedRun");
    const lastInstruction = () => registered.mock.calls.at(-1)![0].instructionText;
    const runner = {
      send() {},
      close() {},
      serializeAttachment() {},
      deserializeAttachment: () => attachment,
    };
    let attachment = { role: "runner" as const, connectedAt: "", runId: 7001, attempt: 1 };
    /** The active run writes `deck`, saves its session if `save`, and completes. */
    const finishRun = async (deck: string, save: boolean) => {
      const run = coord.getState()!.activeRun!;
      attachment = { ...attachment, runId: run.runId };
      coord.attachSocket(runner, attachment);
      const send = (msg: unknown) => coord.handleWebSocketMessage(runner, JSON.stringify(msg));
      send({
        type: "runner.event",
        eventId: `deck-${run.runId}`,
        runId: run.runId,
        attempt: 1,
        revision: run.runId,
        payload: { type: "jsx.reset" },
      });
      send({
        type: "runner.event",
        eventId: `deck-${run.runId}-1`,
        runId: run.runId,
        attempt: 1,
        revision: run.runId,
        payload: { type: "jsx.delta", text: deck },
      });
      if (save) expect((await putCheckpoint(coord, run)).status).toBe(200);
      send({
        type: "runner.complete",
        runId: run.runId,
        attempt: 1,
        exitCode: 0,
        sessionCheckpoint: save ? "uploaded" : "failed",
      });
      await h.client.conversations.reconcile({ issueNumber: 12 });
    };

    // A run that saved its session: the next one resumes it and is told nothing extra
    await finishRun("<Deck>one</Deck>", true);
    await h.client.conversations.continue({ issueNumber: 12, prompt: "refine", messageId: "m-2" });
    expect(lastInstruction()).toBeUndefined();
    expect(h.calls.dispatches.at(-1)).toEqual({
      issueNumber: 12,
      targetRepos: [],
      workerWsUrl: "wss://agent.example.workers.dev/ws/runner/12",
    });

    // That run's session is refused (the relay drops the checkpoint): the next run starts afresh
    // and is handed the deck the dropped session had written
    const dropped = await coord.handleSessionRequest(
      new Request("https://do.internal/session", {
        method: "DELETE",
        headers: runnerHeaders(coord.getState()!.activeRun!),
      }),
    );
    expect(dropped.status).toBe(204);
    await finishRun("<Deck>two</Deck>", false);
    expect(coord.getState()).toMatchObject({ status: "idle", lastCheckpoint: null });
    await h.client.conversations.continue({ issueNumber: 12, prompt: "more", messageId: "m-3" });
    expect(lastInstruction()).toBe(
      "[Session not restored] Your earlier session in this conversation could not be restored, so you do not remember it. This is the deck as it stands; revise it:\n\n```jsx\n<Deck>two</Deck>\n```\n\nmore",
    );

    // A conversation whose checkpoint the Claude Code runner saved before the move to Pi: Pi
    // cannot resume it, so the run is handed the deck as if there were none
    await finishRun("<Deck>three</Deck>", true);
    const { format: _, ...claudeEra } = coord.getState()!.lastCheckpoint!;
    vi.spyOn(coord, "getState").mockReturnValueOnce({
      ...coord.getState()!,
      lastCheckpoint: claudeEra,
    });
    await h.client.conversations.continue({ issueNumber: 12, prompt: "again", messageId: "m-4" });
    expect(lastInstruction()).toBe(
      "[Session not restored] Your earlier session in this conversation could not be restored, so you do not remember it. This is the deck as it stands; revise it:\n\n```jsx\n<Deck>three</Deck>\n```\n\nagain",
    );
  });

  it("does not take a GitHub re-run's success as the conversation's run succeeding", async () => {
    const h = await createWorkerHarness({
      github: {
        async getWorkflowRun(runId) {
          // Re-run on GitHub: the latest attempt succeeded
          return { runId, attempt: 2, status: "completed", conclusion: "success", htmlUrl: "" };
        },
      },
    });
    await h.client.conversations.create({ title: "T", prompt: "first", messageId: "m-1" });
    const coord = h.conversation(12);
    expect((await putCheckpoint(coord, coord.getState()!.activeRun!)).status).toBe(200);
    const settled = vi.spyOn(coord, "reconcileCompletedRun");
    const { state } = await h.client.conversations.reconcile({ issueNumber: 12 });
    expect(settled).toHaveBeenCalledWith(7001, 1, "failure");
    expect(state).toMatchObject({
      status: "failed",
      lastCheckpoint: null,
      pendingCheckpoint: null,
      persistence: { sessionSaved: "discarded" },
    });
  });

  it("hands a run nothing extra when there is neither a checkpoint nor a deck", async () => {
    const h = await createWorkerHarness({
      github: {
        async getWorkflowRun(runId) {
          return { runId, attempt: 1, status: "completed", conclusion: "failure", htmlUrl: "" };
        },
      },
    });
    await h.client.conversations.create({ title: "T", prompt: "first", messageId: "m-1" });
    const coord = h.conversation(12);
    await h.client.conversations.reconcile({ issueNumber: 12 });
    const registered = vi.spyOn(coord, "registerDispatchedRun");
    await h.client.conversations.continue({ issueNumber: 12, prompt: "again", messageId: "m-2" });
    expect(registered.mock.calls.at(-1)![0].instructionText).toBeUndefined();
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
    ).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    // Released before the error went out, not some time after
    expect(h.conversation(12).getState()!.status).toBe("idle");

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
    ).rejects.toMatchObject({ code: "CONFLICT", data: { error: "dispatch_withdrawn" } });
    expect(harness.calls.cancelled).toEqual([4242]);
    expect((await harness.client.conversations.reconcile({ issueNumber: 12 })).state).toMatchObject(
      {
        status: "cancelled",
        activeRun: null,
      },
    );
  });

  it("cancels the started workflow when attaching it to the conversation fails", async () => {
    const stopped: number[] = [];
    const h = await createWorkerHarness({
      github: {
        // GitHub answers at once, so only an awaited release has happened by the response
        async cancelWorkflowRun(runId) {
          stopped.push(runId);
        },
      },
    });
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
    ).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      message: "Attaching the run failed", // the DO's own error text stays on the server
      data: { error: "attach_failed", unstoppedRunIds: [] },
    });
    // The reservation is released at once, so the user can retry right away
    expect(coord.getState()!.status).toBe("idle");
    expect(stopped).toEqual([7001]);

    const other = h.conversation(13);
    other.init({
      repositoryId: "999888",
      issueNumber: 13,
      issueUrl: null,
      title: "T",
      targetRepos: [],
    });
    other.registerDispatchedRun = () => {
      throw "not an Error"; // eslint-disable-line no-throw-literal
    };
    await expect(
      h.client.conversations.continue({ issueNumber: 13, prompt: "p", messageId: "m-2" }),
    ).rejects.toMatchObject({ message: "Attaching the run failed" });
  });

  it("keeps a run the DO did attach although its answer was lost", async () => {
    const h = await createWorkerHarness();
    const coord = h.conversation(12);
    coord.init({
      repositoryId: "999888",
      issueNumber: 12,
      issueUrl: null,
      title: "T",
      targetRepos: [],
    });
    const register = coord.registerDispatchedRun.bind(coord);
    coord.registerDispatchedRun = (params) => {
      register(params);
      throw new Error("connection reset");
    };
    const res = await h.client.conversations.continue({
      issueNumber: 12,
      prompt: "p",
      messageId: "m-1",
    });
    expect(res.state.activeRun?.runId).toBe(7001);
    expect(h.calls.cancelled).toEqual([]);
  });

  it("reports a workflow left running when attaching it failed and GitHub would not stop it", async () => {
    const h = await createWorkerHarness({
      github: {
        async cancelWorkflowRun() {
          throw new Error("GitHub 503");
        },
      },
    });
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
    ).rejects.toMatchObject({
      code: "INTERNAL_SERVER_ERROR",
      message: "Attaching the run failed",
      data: { error: "attach_failed", unstoppedRunIds: [7001] },
    });
    // The workflow may still be running, so the conversation stays claimed (one run at a time)
    expect(h.conversation(12).getState()!.status).toBe("dispatching");
    await expect(
      h.client.conversations.continue({ issueNumber: 12, prompt: "p", messageId: "m-2" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    // A cancel while the claim holds tries that workflow again, and says GitHub still refused
    await expect(h.client.conversations.cancel({ issueNumber: 12 })).resolves.toEqual({
      state: expect.objectContaining({ status: "cancelled", activeRun: null }),
      cancelled: true,
      unstoppedRunIds: [7001],
    });
  });

  it("stops the workflow a held claim recorded when the user cancels it later", async () => {
    let gitHubStops = false;
    const attempted: number[] = [];
    const h = await createWorkerHarness({
      github: {
        async cancelWorkflowRun(runId) {
          attempted.push(runId);
          if (!gitHubStops) throw new Error("GitHub 503");
        },
      },
    });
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
    ).rejects.toMatchObject({ data: { error: "attach_failed", unstoppedRunIds: [7001] } });
    expect(coord.getState()).toMatchObject({ status: "dispatching", activeRun: null });

    gitHubStops = true;
    await expect(h.client.conversations.cancel({ issueNumber: 12 })).resolves.toEqual({
      state: expect.objectContaining({ status: "cancelled", activeRun: null }),
      cancelled: true,
      unstoppedRunIds: [],
    });
    expect(attempted).toEqual([7001, 7001]);
    // Nothing is left to stop, so a second cancel does not go to GitHub
    await expect(h.client.conversations.cancel({ issueNumber: 12 })).resolves.toMatchObject({
      cancelled: false,
      unstoppedRunIds: [],
    });
    expect(attempted).toEqual([7001, 7001]);
  });

  it("still reports the unstopped workflow when the claim cannot be held for it", async () => {
    const h = await createWorkerHarness({
      github: {
        async cancelWorkflowRun() {
          throw new Error("GitHub 503");
        },
      },
    });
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
    coord.holdDispatchForUnstoppedRun = () => {
      throw new Error("DO unavailable");
    };
    await expect(
      h.client.conversations.continue({ issueNumber: 12, prompt: "p", messageId: "m-1" }),
    ).rejects.toMatchObject({
      message: "Attaching the run failed",
      data: { error: "attach_failed", unstoppedRunIds: [7001] },
    });
  });

  it("keeps the run when GitHub refuses to stop it, so a second workflow cannot start", async () => {
    const h = await createWorkerHarness({
      github: {
        async cancelWorkflowRun() {
          // GitHub answers after the DO would have: only an awaited call can fail the cancel
          await new Promise((resolve) => setTimeout(resolve, 20));
          throw new Error("GitHub 503");
        },
      },
    });
    const { state: before } = await h.client.conversations.create({
      title: "T",
      prompt: "p",
      messageId: "m-1",
    });
    await expect(h.client.conversations.cancel({ issueNumber: 12 })).rejects.toMatchObject({
      code: "BAD_GATEWAY",
      message: "GitHub did not confirm that Run #7001 stopped. Try again.",
      data: { error: "github_cancel_failed", runId: 7001 },
    });
    const after = h.conversation(12).getState()!;
    expect({ status: after.status, activeRun: after.activeRun }).toEqual({
      status: before.status,
      activeRun: before.activeRun,
    });
    await expect(
      h.client.conversations.continue({ issueNumber: 12, prompt: "again", messageId: "m-2" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("tells the user about a withdrawn dispatch's workflow that GitHub would not stop", async () => {
    let harness!: Awaited<ReturnType<typeof createWorkerHarness>>;
    harness = await createWorkerHarness({
      github: {
        async dispatchWorkflow() {
          await harness.client.conversations.cancel({ issueNumber: 12 });
          return { repositoryId: "999888", runId: 4343, attempt: 1 };
        },
        async cancelWorkflowRun() {
          throw new Error("GitHub 503");
        },
      },
    });
    await expect(
      harness.client.conversations.create({ title: "T", prompt: "p", messageId: "m-1" }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      data: { error: "dispatch_withdrawn", unstoppedRunIds: [4343] },
    });
  });

  it("also cancels on GitHub a run that attached while the cancel was in flight", async () => {
    const h = await createWorkerHarness();
    const coord = h.conversation(12);
    coord.init({
      repositoryId: "999888",
      issueNumber: 12,
      issueUrl: null,
      title: "T",
      targetRepos: [],
    });
    expect(coord.reserveDispatch("m-1").ok).toBe(true);
    const markRunCancelled = coord.markRunCancelled.bind(coord);
    coord.markRunCancelled = (runId) => {
      // The dispatch's register lands between the handler's state read and its cancel
      coord.registerDispatchedRun({
        runRef: { repositoryId: "999888", runId: 9001, attempt: 1 },
        initialPromptMessageId: "m-1",
        initialPromptText: "p",
      });
      return markRunCancelled(runId);
    };
    const res = await h.client.conversations.cancel({ issueNumber: 12 });
    expect(res.state).toMatchObject({ status: "cancelled", activeRun: null });
    expect(res.unstoppedRunIds).toEqual([]);
    expect(h.calls.cancelled).toEqual([9001]);
  });

  it("reports the cancel even when stopping the late-attached workflow on GitHub fails", async () => {
    const attempted: number[] = [];
    const h = await createWorkerHarness({
      github: {
        async cancelWorkflowRun(runId) {
          attempted.push(runId);
          throw new Error("GitHub 503");
        },
      },
    });
    const coord = h.conversation(12);
    coord.init({
      repositoryId: "999888",
      issueNumber: 12,
      issueUrl: null,
      title: "T",
      targetRepos: [],
    });
    expect(coord.reserveDispatch("m-1").ok).toBe(true);
    const markRunCancelled = coord.markRunCancelled.bind(coord);
    coord.markRunCancelled = (runId) => {
      coord.registerDispatchedRun({
        runRef: { repositoryId: "999888", runId: 9001, attempt: 1 },
        initialPromptMessageId: "m-1",
        initialPromptText: "p",
      });
      return markRunCancelled(runId);
    };
    const res = await h.client.conversations.cancel({ issueNumber: 12 });
    expect(res).toMatchObject({
      state: { status: "cancelled", activeRun: null },
      unstoppedRunIds: [9001],
    });
    expect(attempted).toEqual([9001]);
  });

  it("cancels the GitHub run and marks the conversation cancelled", async () => {
    const h = await createWorkerHarness();
    await h.client.conversations.create({ title: "T", prompt: "p", messageId: "m-1" });
    const res = await h.client.conversations.cancel({ issueNumber: 12 });
    expect(h.calls.cancelled).toEqual([7001]);
    expect(res).toMatchObject({ state: { status: "cancelled", activeRun: null }, cancelled: true });
    // A second click (or another tab) finds nothing left to stop
    await expect(h.client.conversations.cancel({ issueNumber: 12 })).resolves.toMatchObject({
      state: { status: "cancelled" },
      cancelled: false,
      unstoppedRunIds: [],
    });
    expect(h.calls.cancelled).toEqual([7001]);
    await expect(h.client.conversations.cancel({ issueNumber: 99 })).rejects.toMatchObject({
      code: "NOT_FOUND",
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

  it("streams a runner's session checkpoint to and from its conversation's DO, on its verified claims only", async () => {
    const h = await createWorkerHarness();
    await h.client.conversations.create({ title: "T", prompt: "p", messageId: "m-1" });
    const coord = h.conversation(12);
    const seen = vi.spyOn(coord, "handleSessionRequest");
    const url = "https://agent.example.workers.dev/ws/runner/12/session";
    const token = await h.oidc.sign({ ...OIDC_BASE, run_id: "7001" });
    const data = new Uint8Array([9, 8, 7, 6]);
    const sha256 = sha256Hex(data);

    const put = await h.fetch(
      new Request(url, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${token}`,
          [SESSION_FORMAT_HEADER]: SESSION_FORMAT,
          [SESSION_SHA256_HEADER]: sha256,
          [SESSION_BYTES_HEADER]: "4",
          // Made up by the client: never reaches the DO
          "X-Runner-Run-Id": "1",
          "X-Socket-Role": "browser",
        },
        body: data,
      }),
    );
    expect(put.status).toBe(200);
    const forwarded = seen.mock.calls[0]![0];
    expect(forwarded.method).toBe("PUT");
    expect(new URL(forwarded.url).pathname).toBe("/session");
    expect(Object.fromEntries(forwarded.headers)).toEqual({
      "x-runner-repository-id": "999888",
      "x-runner-run-id": "7001",
      "x-runner-attempt": "1",
      "x-session-sha256": sha256,
      "x-session-bytes": "4",
      "x-session-format": SESSION_FORMAT,
    });
    expect(coord.getState()!.pendingCheckpoint).toMatchObject({
      run: { repositoryId: "999888", runId: 7001, attempt: 1 },
      bytes: 4,
      sha256,
    });
    // Pending until the run succeeds: not what a restore gets
    const early = await h.fetch(
      new Request(url, { headers: { Authorization: `Bearer ${token}` } }),
    );
    expect(early.status).toBe(204);

    // The run succeeds, and the next one restores its session
    coord.reconcileCompletedRun(7001, 1, "success");
    await h.client.conversations.continue({ issueNumber: 12, prompt: "more", messageId: "m-2" });
    const next = await h.oidc.sign({ ...OIDC_BASE, run_id: "7002" });
    const get = await h.fetch(new Request(url, { headers: { Authorization: `Bearer ${next}` } }));
    expect(get.status).toBe(200);
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(data);
    expect(get.headers.get(SESSION_SHA256_HEADER)).toBe(sha256);
    const forwardedGet = seen.mock.calls[2]![0];
    expect(forwardedGet.method).toBe("GET");
    expect(forwardedGet.body).toBeNull();
    expect(forwardedGet.headers.has(SESSION_SHA256_HEADER)).toBe(false);

    const drop = await h.fetch(
      new Request(url, { method: "DELETE", headers: { Authorization: `Bearer ${next}` } }),
    );
    expect(drop.status).toBe(204);
    expect(coord.getState()!.lastCheckpoint).toBeNull();
  });

  it("refuses a checkpoint request without a valid token, for another run or a bad issue", async () => {
    const h = await createWorkerHarness();
    await h.client.conversations.create({ title: "T", prompt: "p", messageId: "m-1" });
    const seen = vi.spyOn(h.conversation(12), "handleSessionRequest");
    const base = "https://agent.example.workers.dev/ws/runner";
    const send = async (path: string, headers: Record<string, string>) => {
      const res = await h.fetch(new Request(`${base}${path}`, { headers }));
      return { status: res.status, body: await res.json() };
    };

    expect(await send("/12/session", {})).toEqual({
      status: 401,
      body: { error: "missing_oidc_token" },
    });
    expect(await send("/12/session", { Authorization: "Bearer not.a.jwt" })).toMatchObject({
      status: 401,
      body: { error: "malformed_jwt" },
    });
    expect(seen).not.toHaveBeenCalled();

    const other = await h.oidc.sign({ ...OIDC_BASE, run_id: "999999" });
    expect(await send("/12/session", { Authorization: `Bearer ${other}` })).toEqual({
      status: 403,
      body: { error: "runner_not_authorized_for_conversation" },
    });
    const token = await h.oidc.sign({ ...OIDC_BASE, run_id: "7001" });
    expect(await send("/012/session", { Authorization: `Bearer ${token}` })).toEqual({
      status: 400,
      body: { error: "invalid_issue_number" },
    });
    expect(seen).toHaveBeenCalledTimes(1);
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

describe("Worker HTTP edges", () => {
  const BASE = "https://agent.example.workers.dev";
  const json = async (res: Response) => ({ status: res.status, body: await res.json() });

  it("explains every rejected socket upgrade", async () => {
    const h = await createWorkerHarness();
    const notUpgrade = await h.fetch(new Request(`${BASE}/ws/runner/12`));
    expect([notUpgrade.status, await notUpgrade.text()]).toEqual([
      426,
      "Expected WebSocket upgrade",
    ]);
    const upgrade = { Upgrade: "websocket" };
    expect(
      await json(await h.fetch(new Request(`${BASE}/ws/runner/0`, { headers: upgrade }))),
    ).toEqual({
      status: 400,
      body: { error: "invalid_issue_number" },
    });
    expect(
      await json(await h.fetch(new Request(`${BASE}/ws/runner/12`, { headers: upgrade }))),
    ).toEqual({
      status: 401,
      body: { error: "missing_oidc_token" },
    });
    const forged = await h.fetch(
      new Request(`${BASE}/ws/runner/12`, {
        headers: { ...upgrade, Authorization: "Bearer not.a.jwt" },
      }),
    );
    expect(forged.status).toBe(401);
    expect(((await forged.json()) as { error: string }).error).toBe("malformed_jwt");

    const token = await h.oidc.sign({
      iss: "https://token.actions.githubusercontent.com",
      aud: "https://agent.example.workers.dev",
      sub: "repo:owner/central:ref:refs/heads/main",
      repository_id: "999888",
      workflow_ref: "owner/central/.github/workflows/agent.lock.yml@refs/heads/main",
      run_id: "1",
      run_attempt: "1",
      exp: TEST_NOW + 300,
    });
    const unknownRun = await h.fetch(
      new Request(`${BASE}/ws/runner/12`, {
        headers: { ...upgrade, Authorization: `Bearer ${token}` },
      }),
    );
    expect(await json(unknownRun)).toEqual({
      status: 403,
      body: { error: "runner_not_authorized_for_conversation" },
    });

    const browser = await h.fetch(
      new Request(`${BASE}/ws/browser/12`, {
        headers: { ...upgrade, "Cf-Access-Jwt-Assertion": h.accessJwt },
      }),
    );
    expect(browser.status).toBe(204);
    expect(new URL(h.socketRequests.at(-1)!.url).search).toBe("?afterSeq=0");
  });

  it("checks runner tokens against a workflow pinned to a full ref", async () => {
    const h = await createWorkerHarness({ env: { GITHUB_WORKFLOW_REF: "refs/tags/v1" } });
    await h.client.conversations.create({ title: "T", prompt: "p", messageId: "m-1" });
    const claims = {
      iss: "https://token.actions.githubusercontent.com",
      aud: "https://agent.example.workers.dev",
      sub: "repo:owner/central:ref:refs/tags/v1",
      repository_id: "999888",
      run_id: "7001",
      run_attempt: "1",
      exp: TEST_NOW + 300,
    };
    const connect = async (workflowRef: string) =>
      h.fetch(
        new Request(`${BASE}/ws/runner/12`, {
          headers: {
            Upgrade: "websocket",
            Authorization: `Bearer ${await h.oidc.sign({ ...claims, workflow_ref: workflowRef })}`,
          },
        }),
      );
    const pinned = "owner/central/.github/workflows/agent.lock.yml@refs/tags/v1";
    expect((await connect(pinned)).status).toBe(204);
    expect(
      (await connect("owner/central/.github/workflows/agent.lock.yml@refs/heads/refs/tags/v1"))
        .status,
    ).toBe(403);
  });

  it("explains rejected browser authentication", async () => {
    const h = await createWorkerHarness();
    expect(
      await json(await h.fetch(new Request(`${BASE}${RPC_PREFIX}/config/get`, { method: "POST" }))),
    ).toEqual({
      status: 401,
      body: { error: "unauthorized", message: "Missing Cloudflare Access JWT" },
    });
    const forged = await h.fetch(
      new Request(`${BASE}${RPC_PREFIX}/config/get`, {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": "not.a.jwt" },
      }),
    );
    expect(forged.status).toBe(401);
    expect(((await forged.json()) as { error: string }).error).toBe("malformed_jwt");
  });

  // The verifiers turn every JWT/JWKS failure into an AuthError, so the only way to reach the
  // generic branch is something else failing inside the guarded block — here, the injected clock.
  it("does not let an unexpected failure inside authentication through", async () => {
    const h = await createWorkerHarness({
      clock: () => {
        throw new Error("clock unavailable");
      },
    });
    expect(
      await json(
        await h.fetch(
          new Request(`${BASE}${RPC_PREFIX}/config/get`, {
            method: "POST",
            headers: { "Cf-Access-Jwt-Assertion": h.accessJwt },
          }),
        ),
      ),
    ).toEqual({ status: 401, body: { error: "auth_error", message: "Authentication failed" } });
    const runner = await h.fetch(
      new Request(`${BASE}/ws/runner/12`, {
        headers: { Upgrade: "websocket", Authorization: `Bearer ${h.accessJwt}` },
      }),
    );
    expect(await json(runner)).toEqual({
      status: 401,
      body: { error: "oidc_verification_failed" },
    });
  });

  it("uses the system clock by default", async () => {
    const h = await createWorkerHarness({ clock: "system" });
    expect((await h.client.config.get()).user).toBe("owner@example.com");
  });

  it("answers unknown RPC paths with 404", async () => {
    const h = await createWorkerHarness();
    const res = await h.fetch(
      new Request(`${BASE}${RPC_PREFIX}/nope/missing`, {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": h.accessJwt },
      }),
    );
    expect(res.status).toBe(404);
  });

  // A tab opened before the oRPC v2 deploy still posts v1 requests to /rpc/<procedure>. v2 could
  // read their input, run the procedure and answer in a format v1 cannot parse, losing e.g. the
  // warning about a run left going, so the old path is refused before anything runs.
  it("turns away a client from before the oRPC upgrade without running anything", async () => {
    const h = await createWorkerHarness({
      github: {
        async getWorkflowRun(runId) {
          return { runId, attempt: 1, status: "completed", conclusion: "failure", htmlUrl: "" };
        },
      },
    });
    await h.client.conversations.create({ title: "T", prompt: "p", messageId: "m-1" });
    await h.client.conversations.reconcile({ issueNumber: 12 });
    const res = await h.fetch(
      new Request(`${BASE}/rpc/conversations/continue`, {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": h.accessJwt, "content-type": "application/json" },
        body: JSON.stringify({ json: { issueNumber: 12, prompt: "again", messageId: "m-2" } }),
      }),
    );
    expect(await json(res)).toEqual({
      status: 410,
      body: {
        error: "client_outdated",
        message: "Slide Agent が更新されました。ページを再読み込みしてください。",
      },
    });
    expect(h.calls.dispatches).toHaveLength(1);
    // The same continue through the current client does start a run.
    await h.client.conversations.continue({ issueNumber: 12, prompt: "again", messageId: "m-2" });
    expect(h.calls.dispatches).toHaveLength(2);
  });

  it("explains rejected exports and labels downloads by content type", async () => {
    const h = await createWorkerHarness({ env: { ASSETS: exportViewerAssets().assets } });
    const headers = { "Cf-Access-Jwt-Assertion": h.accessJwt };
    expect(
      await json(
        await h.fetch(new Request(`${BASE}/api/conversations/12/export/pdf`, { headers })),
      ),
    ).toEqual({
      status: 400,
      body: { error: "invalid_export_request" },
    });
    expect(
      await json(await h.fetch(new Request(`${BASE}/api/conversations/x/export/jsx`, { headers }))),
    ).toEqual({
      status: 400,
      body: { error: "invalid_export_request" },
    });
    expect(
      await json(
        await h.fetch(new Request(`${BASE}/api/conversations/12/export/jsx`, { headers })),
      ),
    ).toEqual({
      status: 404,
      body: { error: "conversation_not_found" },
    });
    await h.client.conversations.create({ title: "T", prompt: "p", messageId: "m-1" });
    const jsx = await h.fetch(new Request(`${BASE}/api/conversations/12/export/jsx`, { headers }));
    expect(jsx.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    const html = await h.fetch(
      new Request(`${BASE}/api/conversations/12/export/html`, { headers }),
    );
    expect(html.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(html.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("turns an unexpected failure into a 502 JSON error", async () => {
    const h = await createWorkerHarness({
      env: {
        ASSETS: {
          async fetch() {
            throw new Error("assets offline");
          },
        } as unknown as Fetcher,
      },
    });
    expect(await json(await h.fetch(new Request(`${BASE}/`)))).toEqual({
      status: 502,
      body: { error: "internal_error", message: "assets offline" },
    });
  });

  it("serves files as they are and rewrites app routes to index.html as a plain GET", async () => {
    const seen: Array<{ path: string; method: string; tag: string | null }> = [];
    const h = await createWorkerHarness({
      env: {
        ASSETS: {
          async fetch(request: Request) {
            seen.push({
              path: new URL(request.url).pathname,
              method: request.method,
              tag: request.headers.get("If-None-Match"),
            });
            return new Response("ok");
          },
        } as unknown as Fetcher,
      },
    });
    const get = (path: string, init?: RequestInit) => h.fetch(new Request(`${BASE}${path}`, init));
    await get("/conversations/3", { method: "POST", headers: { "If-None-Match": "abc" } });
    await get("/assets/chunk-without-extension");
    await get("/favicon.ico");
    expect(seen).toEqual([
      { path: "/index.html", method: "GET", tag: "abc" },
      { path: "/assets/chunk-without-extension", method: "GET", tag: null },
      { path: "/favicon.ico", method: "GET", tag: null },
    ]);
    const plain = await get("/favicon.ico");
    expect(plain.headers.get("Cross-Origin-Embedder-Policy")).toBe("require-corp");
    expect(plain.headers.get("Cross-Origin-Resource-Policy")).toBeNull();

    const noAssets = await createWorkerHarness();
    const missing = await noAssets.fetch(new Request(`${BASE}/anything`));
    expect([missing.status, await missing.text()]).toEqual([404, "Not Found"]);
  });

  it("says why a conversation or repo was refused", async () => {
    const h = await createWorkerHarness();
    await expect(h.client.conversations.get({ issueNumber: 5 })).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Conversation not found",
    });
    await expect(
      h.client.conversations.create({
        title: "T",
        prompt: "p",
        messageId: "m",
        targetRepos: ["a/b"],
      }),
    ).rejects.toMatchObject({
      message: "One or more requested repositories are not in the server allowlist",
    });
  });
});

describe("buildAwContextPayload", () => {
  it("only says who dispatched the run: no earlier run is named to continue from", () => {
    expect(JSON.parse(buildAwContextPayload({ issueNumber: 12 }))).toEqual({
      caller: "gh-aw-generative-agent",
      conversation_issue: 12,
    });
  });
});

describe("GitHub client: dispatchWorkflow", () => {
  it("never puts the user's instruction in the workflow inputs, which the run log prints", async () => {
    const bodies: unknown[] = [];
    const client = createGitHubClient({
      token: "t",
      owner: "owner",
      repo: "central",
      repositoryId: "1",
      workflowFile: "agent.lock.yml",
      workflowRef: "main",
      fetchFn: async (_input, init) => {
        bodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : init?.body);
        return Response.json({ workflow_run_id: 4242 });
      },
    });
    await expect(
      client.dispatchWorkflow({
        issueNumber: 12,
        targetRepos: ["owner/a", "owner/b"],
        workerWsUrl: "wss://agent.example/ws/runner/12",
      }),
    ).resolves.toEqual({ repositoryId: "1", runId: 4242, attempt: 1 });
    expect(bodies).toEqual([
      {
        ref: "main",
        return_run_details: true,
        inputs: {
          issue_number: "12",
          target_repos: "owner/a,owner/b",
          worker_ws_url: "wss://agent.example/ws/runner/12",
          aw_context: buildAwContextPayload({ issueNumber: 12 }),
        },
      },
    ]);
  });
});

describe("GitHub client: cancelWorkflowRun", () => {
  const clientAnswering = (status: number) => {
    const calls: string[] = [];
    const client = createGitHubClient({
      token: "t",
      owner: "owner",
      repo: "central",
      repositoryId: "1",
      workflowFile: "agent.lock.yml",
      workflowRef: "main",
      fetchFn: async (input, init) => {
        const url =
          input instanceof Request ? input.url : input instanceof URL ? input.href : input;
        calls.push(`${init?.method ?? "GET"} ${url}`);
        return new Response(null, { status });
      },
    });
    return { client, calls };
  };

  it("treats accepted, already-finished and deleted runs as stopped", async () => {
    for (const status of [202, 409, 404]) {
      const { client, calls } = clientAnswering(status);
      await expect(client.cancelWorkflowRun(7)).resolves.toBeUndefined();
      expect(calls).toEqual([
        "POST https://api.github.com/repos/owner/central/actions/runs/7/cancel",
      ]);
    }
  });

  it("fails when GitHub did not take the cancel", async () => {
    for (const status of [403, 500, 503]) {
      await expect(clientAnswering(status).client.cancelWorkflowRun(7)).rejects.toThrow(
        `GitHub cancel workflow run failed (${status})`,
      );
    }
  });
});
