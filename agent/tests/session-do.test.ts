import { describe, expect, it, vi } from "vite-plus/test";
import { MAX_EVENT_BUFFER, MAX_PENDING_INPUTS } from "../src/protocol";
import {
  ConversationCoordinator,
  type DurableObjectStateLike,
  type WebSocketLike,
} from "../src/session/conversation-do";
import { ConversationStore } from "../src/session/storage";
import { createSqliteStorage } from "./helpers/fake-do";

class MockSocket implements WebSocketLike {
  readonly sent: string[] = [];
  closed: { code?: number; reason?: string } | null = null;
  private attachment: unknown = null;

  send(message: string): void {
    this.sent.push(message);
  }
  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
  }
  serializeAttachment(value: unknown): void {
    this.attachment = value;
  }
  deserializeAttachment(): unknown {
    return this.attachment;
  }
  parsedMessages<T = Record<string, unknown>>(): T[] {
    return this.sent.map((s) => JSON.parse(s) as T);
  }
}

function createMockDoState(): {
  ctx: DurableObjectStateLike;
  sockets: Map<string, Set<MockSocket>>;
} {
  const sql = createSqliteStorage();
  const sockets = new Map<string, Set<MockSocket>>();
  const ctx: DurableObjectStateLike = {
    storage: { sql },
    acceptWebSocket(ws, tags = []) {
      for (const tag of tags) {
        let set = sockets.get(tag);
        if (!set) {
          set = new Set();
          sockets.set(tag, set);
        }
        set.add(ws as MockSocket);
      }
    },
    getWebSockets(tag) {
      if (!tag) {
        const all = new Set<WebSocketLike>();
        for (const set of sockets.values()) {
          for (const ws of set) {
            if (!ws.closed) all.add(ws);
          }
        }
        return [...all];
      }
      return [...(sockets.get(tag) ?? [])].filter((ws) => !ws.closed);
    },
  };
  return { ctx, sockets };
}

describe("Phase 1: SQLite-backed Durable Object coordinator", () => {
  it("buffers pre-boot follow-up inputs without double-sending initial prompt and tracks 3-stage ACKs", async () => {
    let now = 1_700_000_000;
    const { ctx } = createMockDoState();
    const coord = new ConversationCoordinator(ctx, () => now);

    coord.init({
      repositoryId: "repo-123",
      issueNumber: 42,
      issueUrl: "https://github.com/owner/central/issues/42",
      title: "Slide Deck",
      targetRepos: ["owner/app-a", "owner/app-b"],
    });

    expect(coord.reserveDispatch("msg-init").ok).toBe(true);
    const dispatch = coord.registerDispatchedRun({
      runRef: { repositoryId: "repo-123", runId: 1001, attempt: 1 },
      initialPromptMessageId: "msg-init",
      initialPromptText: "Create initial deck",
    });
    expect(dispatch.ok).toBe(true);

    // Prevent concurrent double dispatch (Spec §4.2 & §16): neither a second claim nor an
    // attach without one can displace the attached run
    expect(coord.reserveDispatch("msg-init-2")).toEqual({ ok: false, error: "run_already_active" });
    expect(
      coord.registerDispatchedRun({
        runRef: { repositoryId: "repo-123", runId: 1002, attempt: 1 },
        initialPromptMessageId: "msg-init-2",
        initialPromptText: "Second concurrent run",
      }),
    ).toEqual({ ok: false, error: "dispatch_withdrawn" });
    expect(coord.getSnapshot()!.state.activeRun?.runId).toBe(1001);

    // Connect browser
    const browserWs = new MockSocket();
    coord.attachSocket(browserWs, { role: "browser", connectedAt: new Date().toISOString() });

    // Send follow-up input BEFORE runner connects (during dispatching)
    coord.handleWebSocketMessage(
      browserWs,
      JSON.stringify({
        type: "input",
        messageId: "msg-followup-1",
        text: "Make slide 2 shorter",
        viewContext: { slideIndex: 1, slideCount: 3 },
      }),
    );

    // Duplicate messageId is ignored idempotently
    coord.handleWebSocketMessage(
      browserWs,
      JSON.stringify({
        type: "input",
        messageId: "msg-followup-1",
        text: "Make slide 2 shorter",
      }),
    );

    // Connect authenticated runner
    const runnerWs = new MockSocket();
    coord.attachSocket(runnerWs, {
      role: "runner",
      connectedAt: new Date().toISOString(),
      exp: now + 300,
      runId: 1001,
      attempt: 1,
    });

    coord.handleWebSocketMessage(
      runnerWs,
      JSON.stringify({
        type: "runner.hello",
        runId: 1001,
        attempt: 1,
        resumed: false,
      }),
    );

    // The instruction is not in the workflow inputs: the runner reads it after its hello, first,
    // then the follow-up buffered while CI was booting. A repeated hello sends neither again.
    const doInputs = () =>
      runnerWs
        .parsedMessages<{ type: string; messageId?: string; text?: string }>()
        .filter((m) => m.type === "do.input");
    expect(doInputs()).toEqual([
      { type: "do.input", messageId: "msg-init", text: "Create initial deck" },
      {
        type: "do.input",
        messageId: "msg-followup-1",
        text: "Make slide 2 shorter",
        viewContext: { slideIndex: 1, slideCount: 3 },
      },
    ]);
    coord.handleWebSocketMessage(
      runnerWs,
      JSON.stringify({ type: "runner.hello", runId: 1001, attempt: 1, resumed: false }),
    );
    expect(doInputs()).toHaveLength(2);

    // Runner emits Stage 2 (runner_accepted) and Stage 3 (model_accepted) ACKs
    coord.handleWebSocketMessage(
      runnerWs,
      JSON.stringify({
        type: "runner.input_ack",
        messageId: "msg-followup-1",
        stage: "runner_accepted",
      }),
    );
    coord.handleWebSocketMessage(
      runnerWs,
      JSON.stringify({
        type: "runner.input_ack",
        messageId: "msg-followup-1",
        stage: "model_accepted",
      }),
    );

    const browserEvents = browserWs
      .parsedMessages<{
        type: string;
        event?: { event: { type: string; stage?: string; messageId?: string } };
      }>()
      .filter((m) => m.type === "event" && m.event?.event.type === "input.ack");
    expect(browserEvents.map((e) => e.event?.event.stage)).toEqual([
      "do_accepted",
      "runner_accepted",
      "model_accepted",
    ]);

    // Runner disconnect sets runnerConnection="offline" WITHOUT failing the Run (Spec §5.2)
    coord.handleWebSocketClose(runnerWs);
    const stateAfterDisconnect = coord.getSnapshot()!;
    expect(stateAfterDisconnect.state.runnerConnection).toBe("offline");
    expect(stateAfterDisconnect.state.status).toBe("running");

    // Expired runner OIDC token triggers do.reauth_required + 4001 close (Spec §11.3)
    const runnerWs2 = new MockSocket();
    coord.attachSocket(runnerWs2, {
      role: "runner",
      connectedAt: new Date().toISOString(),
      exp: now + 10,
      runId: 1001,
      attempt: 1,
    });
    now += 20;
    coord.handleWebSocketMessage(
      runnerWs2,
      JSON.stringify({
        type: "runner.event",
        eventId: "ev-expired",
        runId: 1001,
        attempt: 1,
        revision: 1,
        payload: { type: "text.delta", text: "should reject" },
      }),
    );
    expect(runnerWs2.closed?.code).toBe(4001);
  });

  it("compacts SQLite chunks and supports afterSeq browser resume across the compaction boundary", async () => {
    const { ctx } = createMockDoState();
    const coord = new ConversationCoordinator(ctx, () => 1_700_000_000);

    coord.init({
      repositoryId: "repo-123",
      issueNumber: 7,
      issueUrl: null,
      title: "Compaction Test",
      targetRepos: [],
    });

    coord.reserveDispatch("init-7");
    coord.registerDispatchedRun({
      runRef: { repositoryId: "repo-123", runId: 2001, attempt: 1 },
      initialPromptMessageId: "init-7",
      initialPromptText: "Stream many tokens",
    });

    const runnerWs = new MockSocket();
    coord.attachSocket(runnerWs, {
      role: "runner",
      connectedAt: new Date().toISOString(),
      exp: 1_700_000_999,
      runId: 2001,
      attempt: 1,
    });
    coord.handleWebSocketMessage(
      runnerWs,
      JSON.stringify({ type: "runner.hello", runId: 2001, attempt: 1, resumed: false }),
    );

    // Emit more than MAX_EVENT_BUFFER chunks to trigger SQLite compaction
    const totalChunks = MAX_EVENT_BUFFER + 25;
    for (let i = 0; i < totalChunks; i++) {
      coord.handleWebSocketMessage(
        runnerWs,
        JSON.stringify({
          type: "runner.event",
          eventId: `ev-${i}`,
          runId: 2001,
          attempt: 1,
          revision: 1,
          payload: {
            type: "jsx.delta",
            text:
              i === 0
                ? "<Deck><Slide><Heading>"
                : i === totalChunks - 1
                  ? "</Heading></Slide></Deck>"
                  : "a",
          },
        }),
      );
    }

    // Reconnecting browser with afterSeq=1 (compacted) gets fullReload=true + snapshot + deltas
    const browserWs = new MockSocket();
    coord.attachSocket(browserWs, { role: "browser", connectedAt: new Date().toISOString() }, 1);
    const snap = browserWs.parsedMessages<{
      type: string;
      fullReload: boolean;
      jsxSnapshot: string;
      events: Array<{ seq: number; event: { type: string; text?: string } }>;
      droppedGap?: { fromSeq: number; toSeq: number };
    }>()[0]!;
    expect(snap.type).toBe("snapshot");
    expect(snap.fullReload).toBe(true);
    expect(snap.droppedGap).toBeDefined();

    // Incremental reconnect with recent afterSeq returns fullReload=false and only newer events
    const lastSeq = snap.events[snap.events.length - 1]!.seq;
    const browserWsInc = new MockSocket();
    coord.attachSocket(
      browserWsInc,
      { role: "browser", connectedAt: new Date().toISOString() },
      lastSeq - 2,
    );
    const incSnap = browserWsInc.parsedMessages<{
      type: string;
      fullReload: boolean;
      jsxSnapshot: string;
      events: Array<{ seq: number }>;
    }>()[0]!;
    expect(incSnap.fullReload).toBe(false);
    expect(incSnap.jsxSnapshot).toBe("");
    expect(incSnap.events.map((e) => e.seq)).toEqual([lastSeq - 1, lastSeq]);

    const reconstructed =
      snap.jsxSnapshot +
      snap.events
        .filter((e) => e.event.type === "jsx.delta")
        .map((e) => e.event.text ?? "")
        .join("");
    expect(reconstructed.startsWith("<Deck><Slide><Heading>")).toBe(true);
    expect(reconstructed.endsWith("</Heading></Slide></Deck>")).toBe(true);
    expect(reconstructed.length).toBe(
      "<Deck><Slide><Heading>".length + (totalChunks - 2) + "</Heading></Slide></Deck>".length,
    );
  });
});

describe("Run lifecycle: dispatch reservation, finalizing, reconcile, stale saves", () => {
  const RUN = { repositoryId: "repo-1", runId: 501, attempt: 1 };

  function setup() {
    const { ctx } = createMockDoState();
    const coord = new ConversationCoordinator(ctx, () => 1_700_000_000);
    coord.init({
      repositoryId: "repo-1",
      issueNumber: 3,
      issueUrl: null,
      title: "T",
      targetRepos: [],
    });
    return coord;
  }

  /** Reach status "cancelled" the way a user does: cancel a dispatch that is being made. */
  function cancelSomething(coord: ConversationCoordinator) {
    expect(coord.reserveDispatch("m-setup").ok).toBe(true);
    expect(coord.markRunCancelled()?.state.status).toBe("cancelled");
  }

  /** Dispatch RUN through the real reserve → register path and connect its runner. */
  function startRun(coord: ConversationCoordinator) {
    expect(coord.reserveDispatch("m-run").ok).toBe(true);
    const registered = coord.registerDispatchedRun({
      runRef: RUN,
      initialPromptMessageId: "m-run",
      initialPromptText: "Create slides",
    });
    expect(registered.ok).toBe(true);
    const runner = new MockSocket();
    coord.attachSocket(runner, {
      role: "runner",
      connectedAt: "",
      exp: 1_700_000_999,
      runId: RUN.runId,
      attempt: RUN.attempt,
    });
    coord.handleWebSocketMessage(
      runner,
      JSON.stringify({
        type: "runner.hello",
        runId: RUN.runId,
        attempt: RUN.attempt,
        resumed: false,
      }),
    );
    return runner;
  }

  function complete(coord: ConversationCoordinator, runner: MockSocket, sessionSaved: boolean) {
    coord.handleWebSocketMessage(
      runner,
      JSON.stringify({
        type: "runner.complete",
        runId: RUN.runId,
        attempt: RUN.attempt,
        exitCode: 3,
        sessionSaved,
      }),
    );
  }

  it("restores the previous status when the owner releases a failed dispatch, and only the owner", () => {
    const coord = setup();
    cancelSomething(coord); // the conversation's previous status is now "cancelled"
    expect(coord.reserveDispatch("m-1").ok).toBe(true);
    expect(coord.getState()!.status).toBe("dispatching");

    coord.releaseDispatch("someone-else");
    expect(coord.getState()!.status).toBe("dispatching");
    expect(coord.reserveDispatch("m-2")).toEqual({ ok: false, error: "run_already_active" });

    coord.releaseDispatch("m-1");
    expect(coord.getState()!.status).toBe("cancelled");
    expect(coord.reserveDispatch("m-2")).toEqual({ ok: true });
  });

  it("rejects a reused message id even after the conversation frees up", () => {
    const coord = setup();
    expect(coord.reserveDispatch("m-1").ok).toBe(true);
    coord.releaseDispatch("m-1");
    expect(coord.reserveDispatch("m-1")).toEqual({ ok: false, error: "duplicate_dispatch" });
  });

  it("lets only the reserving dispatch attach its run", () => {
    const coord = setup();
    expect(coord.reserveDispatch("m-1").ok).toBe(true);
    const intruder = coord.registerDispatchedRun({
      runRef: { ...RUN, runId: 999 },
      initialPromptMessageId: "m-other",
      initialPromptText: "x",
    });
    expect(intruder).toEqual({ ok: false, error: "dispatch_withdrawn" });

    const owner = coord.registerDispatchedRun({
      runRef: RUN,
      initialPromptMessageId: "m-1",
      initialPromptText: "x",
    });
    expect(owner.ok && owner.state.activeRun).toEqual(RUN);
    expect(owner.ok && owner.state.status).toBe("dispatching");
    expect(coord.reserveDispatch("m-2")).toEqual({ ok: false, error: "run_already_active" });
  });

  it("expires an abandoned reservation after exactly 60 seconds", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-29T00:00:00Z"));
      const coord = setup();
      expect(coord.reserveDispatch("m-1").ok).toBe(true);
      vi.setSystemTime(new Date("2026-11-29T00:00:59.999Z"));
      expect(coord.reserveDispatch("m-2")).toEqual({ ok: false, error: "run_already_active" });
      vi.setSystemTime(new Date("2026-11-29T00:01:00Z"));
      expect(coord.reserveDispatch("m-3")).toEqual({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancelling frees the conversation for the next dispatch", () => {
    const coord = setup();
    expect(coord.reserveDispatch("m-1").ok).toBe(true);
    expect(coord.markRunCancelled()).toMatchObject({
      state: { status: "cancelled" },
      cancelled: true,
      cancelledRun: null,
    });
    expect(coord.reserveDispatch("m-2")).toEqual({ ok: true });
  });

  it("keeps a completed run active as finalizing until GitHub reports the workflow done", () => {
    const coord = setup();
    const runner = startRun(coord);
    expect(coord.getState()).toMatchObject({ status: "running", runnerConnection: "online" });
    const browser = new MockSocket();
    coord.attachSocket(browser, { role: "browser", connectedAt: "" });

    complete(coord, runner, true);
    // Browsers get a run.status event, which is what ends the preview stream
    const statusEvents = browser
      .parsedMessages<{ type: string; event?: { event: { type: string; status?: string } } }>()
      .filter((m) => m.type === "event" && m.event?.event.type === "run.status")
      .map((m) => m.event?.event.status);
    expect(statusEvents).toEqual(["finalizing"]);
    expect(coord.getState()).toMatchObject({
      status: "finalizing",
      activeRun: RUN,
      runnerConnection: "offline",
      lastCheckpointRun: null,
      persistence: { sessionSaved: "saved" },
    });
    expect(coord.reserveDispatch("m-next")).toEqual({ ok: false, error: "run_already_active" });

    // A different run's completion report changes nothing
    expect(coord.reconcileCompletedRun(RUN.runId, 2, "success")).toMatchObject({
      ok: true,
      state: { status: "finalizing", activeRun: RUN },
    });
    expect(coord.reconcileCompletedRun(RUN.runId, RUN.attempt, "success")).toMatchObject({
      ok: true,
      state: {
        status: "idle",
        activeRun: null,
        runnerConnection: "offline",
        lastCheckpointRun: RUN,
      },
    });
    expect(coord.reserveDispatch("m-next")).toEqual({ ok: true });
  });

  it("does not adopt the checkpoint of a workflow that failed after Claude exited", () => {
    const coord = setup();
    complete(coord, startRun(coord), true);
    expect(coord.reconcileCompletedRun(RUN.runId, RUN.attempt, "failure")).toMatchObject({
      ok: true,
      state: { status: "failed", lastCheckpointRun: null },
    });
  });

  it("refuses a runner reconnecting after it reported completion", () => {
    const coord = setup();
    const runner = startRun(coord);
    complete(coord, runner, true);
    expect(coord.isActiveRun(RUN)).toBe(false);

    // A late hello on the still-open socket is closed instead of reviving the run
    coord.handleWebSocketMessage(
      runner,
      JSON.stringify({
        type: "runner.hello",
        runId: RUN.runId,
        attempt: RUN.attempt,
        resumed: true,
      }),
    );
    expect(runner.closed?.code).toBe(4003);
    expect(coord.getState()).toMatchObject({ status: "finalizing", runnerConnection: "offline" });

    // A fresh socket for the same run is not accepted either
    const reconnect = new MockSocket();
    coord.attachSocket(reconnect, {
      role: "runner",
      connectedAt: "",
      exp: 1_700_000_999,
      runId: RUN.runId,
      attempt: RUN.attempt,
    });
    expect(reconnect.closed?.code).toBe(4003);
    expect(coord.getState()!.runnerConnection).toBe("offline");
  });

  it("rejects browser input once the run is finalizing instead of queueing it for the next run", () => {
    const coord = setup();
    complete(coord, startRun(coord), true);
    const browser = new MockSocket();
    coord.attachSocket(browser, { role: "browser", connectedAt: "" });
    coord.handleWebSocketMessage(
      browser,
      JSON.stringify({ type: "input", messageId: "late-1", text: "one more thing" }),
    );
    const last = browser.parsedMessages<{ type: string; code?: string }>().at(-1);
    expect(last).toMatchObject({ type: "error", code: "no_active_run" });
    expect(coord.getSnapshot()!.chatMessages.map((m) => m.id)).not.toContain("late-1");
  });

  it("does not attach a run whose dispatch was cancelled while in flight", () => {
    const coord = setup();
    expect(coord.reserveDispatch("m-1").ok).toBe(true);
    coord.markRunCancelled();
    expect(
      coord.registerDispatchedRun({
        runRef: RUN,
        initialPromptMessageId: "m-1",
        initialPromptText: "x",
      }),
    ).toEqual({ ok: false, error: "dispatch_withdrawn" });
    expect(coord.getState()).toMatchObject({ status: "cancelled", activeRun: null });
    expect(coord.reserveDispatch("m-2")).toEqual({ ok: true });
  });

  it("puts back the previous status when a reservation's Worker never returns", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-29T00:00:00Z"));
      const coord = setup();
      cancelSomething(coord); // the conversation's previous status is now "cancelled"
      expect(coord.reserveDispatch("m-1").ok).toBe(true);
      const browser = new MockSocket();
      coord.attachSocket(browser, { role: "browser", connectedAt: "" });
      vi.setSystemTime(new Date("2026-11-29T00:00:59Z"));
      expect(coord.getState()!.status).toBe("dispatching");
      vi.setSystemTime(new Date("2026-11-29T00:01:00Z"));
      expect(coord.getState()!.status).toBe("cancelled");
      expect(
        browser.parsedMessages<{ type: string; state?: { status: string } }>().at(-1),
      ).toMatchObject({
        type: "state",
        state: { status: "cancelled" },
      });
      // The page has gone back to "cancelled": a late attach from that dispatch is refused
      expect(
        coord.registerDispatchedRun({
          runRef: RUN,
          initialPromptMessageId: "m-1",
          initialPromptText: "x",
        }),
      ).toEqual({ ok: false, error: "dispatch_withdrawn" });
      expect(coord.getState()).toMatchObject({ status: "cancelled", activeRun: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it("records a failed session save without moving the checkpoint", () => {
    const coord = setup();
    complete(coord, startRun(coord), false);
    expect(coord.getState()).toMatchObject({
      status: "finalizing",
      lastCheckpointRun: null,
      persistence: { sessionSaved: "failed" },
    });
  });

  it.each([
    ["success", "idle"],
    ["cancelled", "cancelled"],
    ["failure", "failed"],
    [null, "failed"],
  ] as const)("maps a GitHub conclusion of %s to %s", (conclusion, status) => {
    const coord = setup();
    startRun(coord);
    expect(coord.reconcileCompletedRun(RUN.runId, RUN.attempt, conclusion)).toMatchObject({
      ok: true,
      state: { status, activeRun: null },
    });
  });

  it("authorizes a runner socket only for the exact active run of this repository", () => {
    const coord = setup();
    expect(coord.isActiveRun(RUN)).toBe(false);
    startRun(coord);
    expect(coord.isActiveRun(RUN)).toBe(true);
    expect(coord.isActiveRun({ ...RUN, repositoryId: "other-repo" })).toBe(false);
    expect(coord.isActiveRun({ ...RUN, runId: RUN.runId + 1 })).toBe(false);
    expect(coord.isActiveRun({ ...RUN, attempt: 2 })).toBe(false);
  });

  it("keeps the streamed events when the artifact save failed, and folds them once it succeeds", () => {
    const coord = setup();
    complete(coord, startRun(coord), true);
    const { revision, lastSeq } = coord.getState()!;
    expect(
      coord.confirmPersistence({ revision, run: RUN, persistence: { artifactSaved: "failed" } }),
    ).toMatchObject({
      ok: true,
      purged: false,
      state: { persistence: { artifactSaved: "failed" } },
    });
    expect(coord.getSnapshot()!.state.lastSeq).toBe(lastSeq);
    const browser = new MockSocket();
    coord.attachSocket(browser, { role: "browser", connectedAt: "" });
    const before = browser.parsedMessages<{ events: unknown[] }>()[0]!.events.length;
    expect(before).toBeGreaterThan(0);

    expect(
      coord.confirmPersistence({ revision, run: RUN, persistence: { artifactSaved: "saved" } }),
    ).toMatchObject({
      ok: true,
      purged: true,
    });
    const after = new MockSocket();
    coord.attachSocket(after, { role: "browser", connectedAt: "" });
    expect(after.parsedMessages<{ events: unknown[]; jsxFinalized: boolean }>()[0]).toMatchObject({
      events: [],
      jsxFinalized: true,
    });
  });

  it("accepts a save of the finalizing run and rejects saves built from an older revision or run", () => {
    const coord = setup();
    complete(coord, startRun(coord), true);
    const { revision } = coord.getState()!;

    expect(
      coord.confirmPersistence({ revision, run: { ...RUN, attempt: 2 }, persistence: {} }),
    ).toEqual({ ok: false, error: "stale_persistence_rejected" });
    expect(coord.confirmPersistence({ revision, run: null, persistence: {} })).toEqual({
      ok: false,
      error: "stale_persistence_rejected",
    });

    const saved = coord.confirmPersistence({
      revision,
      run: RUN,
      persistence: { artifactSaved: "saved", artifactId: "art-9" },
    });
    expect(saved).toMatchObject({
      ok: true,
      purged: true,
      state: { status: "finalizing", activeRun: RUN, persistence: { artifactId: "art-9" } },
    });

    coord.reconcileCompletedRun(RUN.runId, RUN.attempt, "success");
    expect(
      coord.confirmPersistence({ revision: revision + 1, run: null, persistence: {} }),
    ).toEqual({ ok: false, error: "stale_persistence_rejected" });
    expect(coord.confirmPersistence({ revision, run: null, persistence: {} }).ok).toBe(true);
  });

  it("reports an uninitialized conversation instead of throwing", () => {
    const { ctx } = createMockDoState();
    const coord = new ConversationCoordinator(ctx);
    expect(coord.getState()).toBeNull();
    expect(coord.getSnapshot()).toBeNull();
    expect(coord.reserveDispatch("m")).toEqual({ ok: false, error: "not_initialized" });
    expect(
      coord.registerDispatchedRun({
        runRef: RUN,
        initialPromptMessageId: "m",
        initialPromptText: "x",
      }),
    ).toEqual({ ok: false, error: "not_initialized" });
    coord.releaseDispatch("m"); // nothing to release, nothing to break
    expect(coord.markRunCancelled()).toBeNull();
    expect(coord.reconcileCompletedRun(1, 1, "success")).toEqual({
      ok: false,
      error: "not_initialized",
    });
    expect(coord.confirmPersistence({ revision: 0, run: null, persistence: {} })).toEqual({
      ok: false,
      error: "not_initialized",
    });
  });

  it("frees the conversation as soon as the attached run ends, without waiting out the reservation", () => {
    const coord = setup();
    startRun(coord);
    coord.reconcileCompletedRun(RUN.runId, RUN.attempt, "success");
    // Well within the 60s the reservation would have lasted
    expect(coord.reserveDispatch("m-next")).toEqual({ ok: true });
  });

  it("keeps the cancel the user asked for when a cancelled dispatch is then released", () => {
    const coord = setup();
    expect(coord.reserveDispatch("m-1").ok).toBe(true);
    coord.markRunCancelled();
    coord.releaseDispatch("m-1");
    expect(coord.getState()!.status).toBe("cancelled");
    expect(coord.reserveDispatch("m-2")).toEqual({ ok: true });
  });

  it("lets a run that already reported a terminal status be replaced by a new dispatch", () => {
    const coord = setup();
    const runner = startRun(coord);
    coord.handleWebSocketMessage(
      runner,
      JSON.stringify({
        type: "runner.event",
        eventId: "st-1",
        runId: RUN.runId,
        attempt: RUN.attempt,
        revision: 0,
        payload: { type: "run.status", status: "failed", detail: "boom" },
      }),
    );
    expect(coord.getState()).toMatchObject({ status: "failed", activeRun: RUN });
    expect(coord.reserveDispatch("m-next")).toEqual({ ok: true });
  });

  it("marks the runner online as soon as its socket is accepted, and tells browsers", () => {
    const coord = setup();
    expect(coord.reserveDispatch("m-run").ok).toBe(true);
    coord.registerDispatchedRun({
      runRef: RUN,
      initialPromptMessageId: "m-run",
      initialPromptText: "x",
    });
    const browser = new MockSocket();
    coord.attachSocket(browser, { role: "browser", connectedAt: "" });
    coord.attachSocket(new MockSocket(), {
      role: "runner",
      connectedAt: "",
      exp: 1_700_000_999,
      runId: RUN.runId,
      attempt: RUN.attempt,
    });
    expect(coord.getState()).toMatchObject({ status: "dispatching", runnerConnection: "online" });
    expect(
      browser.parsedMessages<{ type: string; state?: { runnerConnection: string } }>().at(-1),
    ).toMatchObject({
      type: "state",
      state: { runnerConnection: "online" },
    });
  });

  it("closes a socket whose hello names a different run than it authenticated as", () => {
    const coord = setup();
    const runner = startRun(coord);
    coord.handleWebSocketMessage(
      runner,
      JSON.stringify({ type: "runner.hello", runId: RUN.runId + 1, attempt: 1, resumed: false }),
    );
    expect(runner.closed).toEqual({ code: 4003, reason: "run_mismatch" });
  });

  it("stores the final JSX on completion and tells browsers why it is finalizing, for every run", () => {
    const coord = setup();
    const browser = new MockSocket();
    coord.attachSocket(browser, { role: "browser", connectedAt: "" });
    const runner = startRun(coord);
    coord.handleWebSocketMessage(
      runner,
      JSON.stringify({
        type: "runner.complete",
        runId: RUN.runId,
        attempt: RUN.attempt,
        exitCode: 3,
        sessionSaved: true,
        finalJsx: "<Deck><Slide>final</Slide></Deck>",
      }),
    );
    expect(coord.getSnapshot()).toMatchObject({
      jsx: "<Deck><Slide>final</Slide></Deck>",
      jsxFinalized: true,
    });
    coord.reconcileCompletedRun(RUN.runId, RUN.attempt, "success");

    // A second run's completion is its own event, not a duplicate of the first one
    expect(coord.reserveDispatch("m-2").ok).toBe(true);
    const run2 = { ...RUN, runId: 502 };
    coord.registerDispatchedRun({
      runRef: run2,
      initialPromptMessageId: "m-2",
      initialPromptText: "y",
    });
    const runner2 = new MockSocket();
    coord.attachSocket(runner2, {
      role: "runner",
      connectedAt: "",
      exp: 1_700_000_999,
      runId: 502,
      attempt: 1,
    });
    coord.handleWebSocketMessage(
      runner2,
      JSON.stringify({ type: "runner.hello", runId: 502, attempt: 1, resumed: true }),
    );
    coord.handleWebSocketMessage(
      runner2,
      JSON.stringify({
        type: "runner.complete",
        runId: 502,
        attempt: 1,
        exitCode: 0,
        sessionSaved: true,
      }),
    );

    const finalizing = browser
      .parsedMessages<{
        type: string;
        event?: { runId: number; event: { type: string; status?: string; detail?: string } };
      }>()
      .filter((m) => m.event?.event.status === "finalizing")
      .map((m) => [m.event?.runId, m.event?.event.detail]);
    expect(finalizing).toEqual([
      [501, "Claude Code exited with code 3; saving the session checkpoint"],
      [502, "Claude Code exited with code 0; saving the session checkpoint"],
    ]);
  });

  it("closes a late hello after completion with a reason the runner can log", () => {
    const coord = setup();
    const runner = startRun(coord);
    complete(coord, runner, true);
    coord.handleWebSocketMessage(
      runner,
      JSON.stringify({
        type: "runner.hello",
        runId: RUN.runId,
        attempt: RUN.attempt,
        resumed: true,
      }),
    );
    expect(runner.closed).toEqual({ code: 4003, reason: "run_completed" });
  });

  it("only moves the checkpoint for a successful workflow whose session was saved", () => {
    const coord = setup();
    complete(coord, startRun(coord), false);
    expect(coord.reconcileCompletedRun(RUN.runId, RUN.attempt, "success")).toMatchObject({
      ok: true,
      state: { status: "idle", lastCheckpointRun: null },
    });
  });

  it("tells browsers when a run is cancelled and when a save is recorded", () => {
    const coord = setup();
    const browser = new MockSocket();
    coord.attachSocket(browser, { role: "browser", connectedAt: "" });
    startRun(coord);
    coord.markRunCancelled(RUN.runId);
    const messages = browser.parsedMessages<{
      type: string;
      event?: { event: { type: string; status?: string; detail?: string } };
      state?: { status: string; persistence: { artifactId: string | null } };
    }>();
    expect(
      messages.filter((m) => m.event?.event.type === "run.status").map((m) => m.event?.event),
    ).toEqual([
      { type: "run.status", status: "cancelled", detail: "Workflow run cancelled by user" },
    ]);
    expect(messages.at(-1)).toMatchObject({ type: "state", state: { status: "cancelled" } });

    const { revision } = coord.getState()!;
    coord.confirmPersistence({
      revision,
      run: null,
      persistence: { artifactSaved: "saved", artifactId: "a-1" },
    });
    expect(
      browser
        .parsedMessages<{ type: string; state?: { persistence: { artifactId: string } } }>()
        .at(-1),
    ).toMatchObject({
      type: "state",
      state: { persistence: { artifactId: "a-1" } },
    });
  });

  it("ignores a cancel for a run that is no longer the active one", () => {
    const coord = setup();
    startRun(coord);
    expect(coord.markRunCancelled(RUN.runId + 1)).toEqual({
      state: expect.objectContaining({ status: "running", activeRun: RUN }),
      cancelled: false,
      cancelledRun: null,
    });
  });

  it("consumes the reservation when the run attaches, so its expiry cannot rewrite a live run", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-29T00:00:00Z"));
      const coord = setup();
      startRun(coord);
      vi.setSystemTime(new Date("2026-11-29T00:05:00Z"));
      expect(coord.getState()).toMatchObject({ status: "running", activeRun: RUN });
    } finally {
      vi.useRealTimers();
    }
  });

  it("undoes an abandoned or released reservation once, without re-announcing it later", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-29T00:00:00Z"));
      const coord = setup();
      const browser = new MockSocket();
      coord.attachSocket(browser, { role: "browser", connectedAt: "" });
      const states = () =>
        browser
          .parsedMessages<{ type: string; state?: { status: string } }>()
          .filter((m) => m.type === "state");
      /** How many state announcements `read` caused. */
      const announcedBy = (read: () => void) => {
        const before = states().length;
        read();
        return states().length - before;
      };

      cancelSomething(coord); // the conversation's previous status is now "cancelled"
      expect(coord.reserveDispatch("m-1").ok).toBe(true);
      vi.setSystemTime(new Date("2026-11-29T00:01:00Z"));
      expect(announcedBy(() => coord.getState())).toBe(1);
      expect(states().at(-1)?.state?.status).toBe("cancelled");
      expect(announcedBy(() => coord.getState())).toBe(0);

      expect(coord.reserveDispatch("m-2").ok).toBe(true);
      coord.releaseDispatch("m-2");
      expect(states().at(-1)?.state?.status).toBe("cancelled");
      vi.setSystemTime(new Date("2026-11-29T00:05:00Z"));
      expect(announcedBy(() => coord.getState())).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never attaches a cancelled dispatch, even after later dispatches came and went", () => {
    const coord = setup();
    expect(coord.reserveDispatch("m-a").ok).toBe(true);
    coord.markRunCancelled(); // the user stops it while GitHub is still answering
    expect(coord.reserveDispatch("m-b").ok).toBe(true);
    // A's late attach while B holds the conversation names the real reason and leaves B alone
    expect(
      coord.registerDispatchedRun({
        runRef: RUN,
        initialPromptMessageId: "m-a",
        initialPromptText: "x",
      }),
    ).toEqual({ ok: false, error: "dispatch_withdrawn" });
    expect(coord.getState()).toMatchObject({ status: "dispatching", activeRun: null });
    coord.releaseDispatch("m-b"); // B's dispatch failed
    expect(
      coord.registerDispatchedRun({
        runRef: RUN,
        initialPromptMessageId: "m-a",
        initialPromptText: "x",
      }),
    ).toEqual({ ok: false, error: "dispatch_withdrawn" });
    expect(coord.getState()).toMatchObject({ status: "cancelled", activeRun: null });
  });

  it("ignores a cancel aimed at an older run while a new dispatch is reserved", () => {
    const coord = setup();
    expect(coord.reserveDispatch("m-1").ok).toBe(true);
    expect(coord.markRunCancelled(RUN.runId)).toEqual({
      state: expect.objectContaining({ status: "dispatching" }),
      cancelled: false,
      cancelledRun: null,
    });
    const attached = coord.registerDispatchedRun({
      runRef: { ...RUN, runId: 777 },
      initialPromptMessageId: "m-1",
      initialPromptText: "x",
    });
    expect(attached.ok).toBe(true);
  });

  it("refuses a slow dispatch whose expired claim a newer dispatch took over", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-29T00:00:00Z"));
      const coord = setup();
      expect(coord.reserveDispatch("m-1").ok).toBe(true);
      vi.setSystemTime(new Date("2026-11-29T00:01:30Z"));
      expect(coord.reserveDispatch("m-2").ok).toBe(true); // m-1's claim expired; m-2 takes over
      coord.markRunCancelled();
      expect(
        coord.registerDispatchedRun({
          runRef: RUN,
          initialPromptMessageId: "m-1",
          initialPromptText: "x",
        }),
      ).toEqual({ ok: false, error: "dispatch_withdrawn" });
      expect(coord.getState()).toMatchObject({ status: "cancelled", activeRun: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses a dispatch that outlived its claim even if nothing read the state meanwhile", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-29T00:00:00Z"));
      const coord = setup();
      const browser = new MockSocket();
      coord.attachSocket(browser, { role: "browser", connectedAt: "" });
      expect(coord.reserveDispatch("m-1").ok).toBe(true);
      vi.setSystemTime(new Date("2026-11-29T00:01:30Z"));
      expect(
        coord.registerDispatchedRun({
          runRef: RUN,
          initialPromptMessageId: "m-1",
          initialPromptText: "x",
        }),
      ).toEqual({ ok: false, error: "dispatch_withdrawn" });
      expect(coord.getState()).toMatchObject({ status: "idle", activeRun: null });
      expect(
        browser
          .parsedMessages<{ type: string; state?: { status: string } }>()
          .filter((m) => m.type === "state")
          .at(-1)?.state?.status,
      ).toBe("idle");
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets a cancel free a conversation stuck in dispatching with no run or claim behind it", () => {
    const coord = setup();
    expect(coord.reserveDispatch("m-1").ok).toBe(true);
    // As if an attach had consumed the claim and then failed before saving the run
    (
      coord as unknown as { store: { clearDispatchReservation(): void } }
    ).store.clearDispatchReservation();
    expect(coord.getState()).toMatchObject({ status: "dispatching", activeRun: null });
    expect(coord.markRunCancelled()?.state.status).toBe("cancelled");
    expect(coord.reserveDispatch("m-2").ok).toBe(true);
  });

  it("undoes an expired claim before deciding there is something to cancel", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-29T00:00:00Z"));
      const coord = setup();
      expect(coord.reserveDispatch("m-1").ok).toBe(true);
      vi.setSystemTime(new Date("2026-11-29T00:01:30Z"));
      expect(coord.markRunCancelled()).toEqual({
        state: expect.objectContaining({ status: "idle" }),
        cancelled: false,
        cancelledRun: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("still cancels a run that reported a terminal status but was never settled", () => {
    const coord = setup();
    const runner = startRun(coord);
    coord.handleWebSocketMessage(
      runner,
      JSON.stringify({
        type: "runner.event",
        eventId: "st-x",
        runId: RUN.runId,
        attempt: RUN.attempt,
        revision: 0,
        payload: { type: "run.status", status: "failed" },
      }),
    );
    expect(coord.markRunCancelled()).toMatchObject({
      state: { status: "cancelled", activeRun: null },
      cancelled: true,
      cancelledRun: RUN,
    });
  });

  it("leaves a conversation with nothing to cancel as it is", () => {
    const coord = setup();
    startRun(coord);
    coord.reconcileCompletedRun(RUN.runId, RUN.attempt, "success");
    expect(coord.markRunCancelled()).toEqual({
      state: expect.objectContaining({ status: "idle" }),
      cancelled: false,
      cancelledRun: null,
    });
    expect(coord.getState()!.status).toBe("idle");
  });

  it("reports which run a cancel stopped", () => {
    const coord = setup();
    startRun(coord);
    expect(coord.markRunCancelled()).toMatchObject({
      state: { status: "cancelled" },
      cancelled: true,
      cancelledRun: RUN,
    });
  });

  it("hands a cancel the workflow a held claim could not attach or stop, once", () => {
    const coord = setup();
    expect(coord.reserveDispatch("m-1").ok).toBe(true);
    coord.holdDispatchForUnstoppedRun("m-other", { ...RUN, runId: 999 }); // not this claim's
    coord.holdDispatchForUnstoppedRun("m-1", RUN);
    expect(coord.getState()).toMatchObject({ status: "dispatching", activeRun: null });
    expect(coord.reserveDispatch("m-2")).toEqual({ ok: false, error: "run_already_active" });

    expect(coord.markRunCancelled()).toEqual({
      state: expect.objectContaining({ status: "cancelled", activeRun: null }),
      cancelled: true,
      cancelledRun: RUN,
    });
    expect(coord.markRunCancelled()).toEqual({
      state: expect.objectContaining({ status: "cancelled" }),
      cancelled: false,
      cancelledRun: null,
    });
  });

  it("ignores an unstopped workflow reported by a dispatch that no longer holds the claim", () => {
    const coord = setup();
    expect(coord.reserveDispatch("m-1").ok).toBe(true);
    coord.holdDispatchForUnstoppedRun("m-other", RUN);
    expect(coord.markRunCancelled()).toEqual({
      state: expect.objectContaining({ status: "cancelled" }),
      cancelled: true,
      cancelledRun: null,
    });
  });

  it("forgets a held claim's workflow once the claim expires, and a new claim starts clean", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-29T00:00:00Z"));
      const coord = setup();
      expect(coord.reserveDispatch("m-1").ok).toBe(true);
      coord.holdDispatchForUnstoppedRun("m-1", RUN);
      vi.setSystemTime(new Date("2026-11-29T00:00:59.999Z"));
      expect(coord.getState()!.status).toBe("dispatching"); // holding keeps the claim's expiry
      vi.setSystemTime(new Date("2026-11-29T00:01:00Z"));
      expect(coord.getState()!.status).toBe("idle");

      expect(coord.reserveDispatch("m-2").ok).toBe(true);
      expect(coord.markRunCancelled()).toEqual({
        state: expect.objectContaining({ status: "cancelled" }),
        cancelled: true,
        cancelledRun: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("still stops a slow dispatch from attaching when the cancel comes after its reservation expired", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-11-29T00:00:00Z"));
      const coord = setup();
      expect(coord.reserveDispatch("m-slow").ok).toBe(true);
      vi.setSystemTime(new Date("2026-11-29T00:01:30Z"));
      expect(coord.getState()!.status).toBe("idle"); // the expired claim was undone
      coord.markRunCancelled();
      expect(
        coord.registerDispatchedRun({
          runRef: RUN,
          initialPromptMessageId: "m-slow",
          initialPromptText: "x",
        }),
      ).toEqual({ ok: false, error: "dispatch_withdrawn" });

      // A new dispatch is still possible afterwards
      expect(coord.reserveDispatch("m-2").ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Browser commands", () => {
  const RUN = { repositoryId: "repo-1", runId: 501, attempt: 1 };
  type Msg = {
    type: string;
    code?: string;
    message?: string;
    event?: { event: Record<string, unknown> };
  };

  function setup(withRun = true) {
    const { ctx } = createMockDoState();
    const coord = new ConversationCoordinator(ctx, () => 1_700_000_000);
    coord.init({
      repositoryId: "repo-1",
      issueNumber: 3,
      issueUrl: null,
      title: "T",
      targetRepos: [],
    });
    if (withRun) {
      coord.reserveDispatch("m-run");
      coord.registerDispatchedRun({
        runRef: RUN,
        initialPromptMessageId: "m-run",
        initialPromptText: "x",
      });
    }
    const browser = new MockSocket();
    coord.attachSocket(browser, { role: "browser", connectedAt: "" });
    const send = (cmd: unknown) => coord.handleWebSocketMessage(browser, JSON.stringify(cmd));
    const last = () => browser.parsedMessages<Msg>().at(-1);
    return { coord, browser, send, last };
  }

  function connectRunner(coord: ConversationCoordinator) {
    const runner = new MockSocket();
    coord.attachSocket(runner, {
      role: "runner",
      connectedAt: "",
      exp: 1_700_000_999,
      runId: 501,
      attempt: 1,
    });
    coord.handleWebSocketMessage(
      runner,
      JSON.stringify({ type: "runner.hello", runId: 501, attempt: 1, resumed: false }),
    );
    return runner;
  }

  it("rejects malformed commands and input when no run reads it", () => {
    const { send, last } = setup(false);
    send({ type: "dance" });
    expect(last()).toEqual({
      type: "error",
      code: "invalid_command",
      message: "Malformed client command",
    });
    send({ type: "input", messageId: "m-1", text: "hi" });
    expect(last()).toEqual({
      type: "error",
      code: "no_active_run",
      message: "No active run; dispatch a new run via HTTP API to continue the conversation.",
    });
    send({ type: "interrupt", commandId: "c-1" });
    expect(last()).toEqual({
      type: "error",
      code: "no_active_run",
      message: "No active run to interrupt",
    });
    send({ type: "close", commandId: "x-1" });
    expect(last()).toEqual({
      type: "error",
      code: "no_active_run",
      message: "No live run to end",
    });
  });

  it("acknowledges input at the DO, forwards it to a connected runner once, and ignores a re-send", () => {
    const { coord, browser, send, last } = setup();
    const runner = connectRunner(coord);
    send({
      type: "input",
      messageId: "in-1",
      text: "make it shorter",
      viewContext: { slideIndex: 1, slideCount: 3 },
    });
    expect(last()?.event?.event).toEqual({
      type: "input.ack",
      messageId: "in-1",
      stage: "do_accepted",
    });
    expect(runner.parsedMessages().filter((m) => m.type === "do.input")).toEqual([
      { type: "do.input", messageId: "m-run", text: "x" }, // the run's instruction, on hello
      {
        type: "do.input",
        messageId: "in-1",
        text: "make it shorter",
        viewContext: { slideIndex: 1, slideCount: 3 },
      },
    ]);
    const seen = browser.parsedMessages().length;
    send({ type: "input", messageId: "in-1", text: "make it shorter" });
    expect(
      runner.parsedMessages<{ type: string }>().filter((m) => m.type === "do.input"),
    ).toHaveLength(2);
    expect(browser.parsedMessages()).toHaveLength(seen); // a re-send is silent, not an error
    // Each message id gets its own ack event
    send({ type: "input", messageId: "in-2", text: "and bolder" });
    expect(last()?.event?.event).toEqual({
      type: "input.ack",
      messageId: "in-2",
      stage: "do_accepted",
    });
  });

  it("refuses input once the buffer for an offline runner is full, and takes it again after it drains", () => {
    const { coord, send, last } = setup();
    for (let i = 0; i < MAX_PENDING_INPUTS; i++)
      send({ type: "input", messageId: `q-${i}`, text: "x" });
    expect(last()?.event?.event).toMatchObject({
      type: "input.ack",
      messageId: `q-${MAX_PENDING_INPUTS - 1}`,
    });
    send({ type: "input", messageId: "q-over", text: "x" });
    expect(last()).toEqual({
      type: "error",
      code: "input_buffer_full",
      message: "Pending input buffer limit reached",
    });

    // Once the runner drains the queue (the run's instruction, which took no follow-up's place,
    // then the follow-ups), the refused message can be sent again
    const runner = connectRunner(coord);
    expect(
      runner
        .parsedMessages<{ type: string; messageId: string }>()
        .filter((m) => m.type === "do.input")
        .map((m) => m.messageId),
    ).toEqual(["m-run", ...Array.from({ length: MAX_PENDING_INPUTS }, (_, i) => `q-${i}`)]);
    send({ type: "input", messageId: "q-over", text: "x" });
    expect(last()?.event?.event).toEqual({
      type: "input.ack",
      messageId: "q-over",
      stage: "do_accepted",
    });
  });

  it("puts a new run's instruction ahead of input an earlier run never read, and drops that run's own instruction", () => {
    const { coord, send } = setup(); // run 501's runner never connects
    send({ type: "input", messageId: "left-1", text: "for the first run" });
    expect(coord.markRunCancelled()?.cancelled).toBe(true);

    expect(coord.reserveDispatch("m-next").ok).toBe(true);
    coord.registerDispatchedRun({
      runRef: { ...RUN, runId: 502 },
      initialPromptMessageId: "m-next",
      initialPromptText: "second run",
    });
    const runner = new MockSocket();
    coord.attachSocket(runner, {
      role: "runner",
      connectedAt: "",
      exp: 1_700_000_999,
      runId: 502,
      attempt: 1,
    });
    coord.handleWebSocketMessage(
      runner,
      JSON.stringify({ type: "runner.hello", runId: 502, attempt: 1, resumed: false }),
    );
    expect(runner.parsedMessages().filter((m) => m.type === "do.input")).toEqual([
      { type: "do.input", messageId: "m-next", text: "second run" },
      { type: "do.input", messageId: "left-1", text: "for the first run" },
    ]);
  });

  it("never lets a run's instruction and an input share a message id", () => {
    const { coord, send } = setup();
    const runner = connectRunner(coord);
    // The id is the run's instruction already: an input reusing it is a silent duplicate
    send({ type: "input", messageId: "m-run", text: "same id" });
    send({ type: "input", messageId: "in-1", text: "y" });
    expect(
      runner
        .parsedMessages<{ type: string; messageId: string }>()
        .filter((m) => m.type === "do.input")
        .map((m) => m.messageId),
    ).toEqual(["m-run", "in-1"]);
    expect(coord.getSnapshot()!.chatMessages.map((m) => [m.id, m.text])).toEqual([
      ["m-run", "x"],
      ["in-1", "y"],
    ]);
    // And a dispatch cannot take an input's id for its instruction
    coord.markRunCancelled();
    expect(coord.reserveDispatch("in-1")).toEqual({ ok: false, error: "duplicate_dispatch" });
    expect(coord.reserveDispatch("m-new")).toEqual({ ok: true });
  });

  it("sends an interrupt to the runner once per command, or explains that it is offline", () => {
    const { coord, send, last } = setup();
    send({ type: "interrupt", commandId: "c-off" });
    expect(last()?.event?.event).toEqual({
      type: "interrupt.result",
      commandId: "c-off",
      stopped: false,
      resumable: false,
      detail: "Runner is currently offline; use workflow cancellation to stop the CI job.",
    });
    send({ type: "interrupt", commandId: "c-off-2" });
    expect(last()?.event?.event).toMatchObject({ type: "interrupt.result", commandId: "c-off-2" });
    const runner = connectRunner(coord);
    send({ type: "interrupt", commandId: "c-1" });
    send({ type: "interrupt", commandId: "c-1" });
    expect(runner.parsedMessages().filter((m) => m.type === "do.interrupt")).toEqual([
      { type: "do.interrupt", commandId: "c-1" },
    ]);
  });

  it("asks the connected runner to end the run once per command, and says why it cannot otherwise", () => {
    const { coord, send, last } = setup();
    const closes = (runner: MockSocket) =>
      runner.parsedMessages<{ type: string }>().filter((m) => m.type === "do.close");

    // Dispatched but not yet connected: nothing reads stdin, and the refusal says so
    send({ type: "close", commandId: "x-early" });
    expect(last()).toEqual({
      type: "error",
      code: "runner_offline",
      message: "The runner is not connected yet; end the run once it is, or stop it instead.",
    });

    const runner = connectRunner(coord);
    // A command refused while offline is not spent: the same click retried now goes through
    send({ type: "close", commandId: "x-early" });
    send({ type: "close", commandId: "x-early" });
    send({ type: "close", commandId: "x-2" });
    expect(closes(runner)).toEqual([
      { type: "do.close", commandId: "x-early" },
      { type: "do.close", commandId: "x-2" },
    ]);

    // Once Claude has exited the run only waits for its checkpoint upload; there is nothing to end
    coord.handleWebSocketMessage(
      runner,
      JSON.stringify({
        type: "runner.complete",
        runId: 501,
        attempt: 1,
        exitCode: 0,
        sessionSaved: true,
      }),
    );
    expect(coord.getState()?.status).toBe("finalizing");
    send({ type: "close", commandId: "x-3" });
    expect(last()).toEqual({ type: "error", code: "no_active_run", message: "No live run to end" });
    expect(closes(runner)).toHaveLength(2);
  });

  it("answers a resume with the events after the browser's position", () => {
    const { coord, send, last } = setup();
    const runner = connectRunner(coord);
    for (const [i, text] of ["<Deck>", "<Slide>"].entries()) {
      coord.handleWebSocketMessage(
        runner,
        JSON.stringify({
          type: "runner.event",
          eventId: `e-${i}`,
          runId: 501,
          attempt: 1,
          revision: 1,
          payload: { type: "jsx.delta", text },
        }),
      );
    }
    const { lastSeq } = coord.getState()!;
    send({ type: "resume", afterSeq: lastSeq - 1 });
    expect(last()).toMatchObject({
      type: "snapshot",
      fullReload: false,
      events: [{ seq: lastSeq }],
    });
  });
});

describe("ConversationStore.buildResumeBundle", () => {
  function storeWithEvents(count: number) {
    const store = new ConversationStore(createSqliteStorage());
    store.initConversation({
      repositoryId: "r",
      issueNumber: 1,
      issueUrl: null,
      title: "T",
      targetRepos: [],
    });
    for (let i = 1; i <= count; i++) {
      store.appendRunEvent({
        eventId: `e-${i}`,
        runId: 1,
        attempt: 1,
        revision: 1,
        payload: { type: "jsx.delta", text: `${i},` },
      });
    }
    return store;
  }
  const seqs = (bundle: { events: Array<{ seq: number }> }) => bundle.events.map((e) => e.seq);

  it("sends everything on a first connect and only newer events on a resume", () => {
    const store = storeWithEvents(3);
    const first = store.buildResumeBundle(0);
    expect(first).toMatchObject({
      fullReload: true,
      jsxSnapshot: "",
      snapshotSeq: 0,
      jsxFinalized: false,
    });
    expect(seqs(first)).toEqual([1, 2, 3]);
    expect(first.droppedGap).toBeUndefined();
    const resumed = store.buildResumeBundle(2);
    expect(resumed).toMatchObject({ fullReload: false, jsxSnapshot: "" });
    expect(seqs(resumed)).toEqual([3]);
  });

  it("falls back to a full reload with the gap named once the browser's position was compacted away", () => {
    const store = storeWithEvents(MAX_EVENT_BUFFER + 1); // over the buffer: the oldest get compacted
    const full = store.buildResumeBundle(0);
    const compacted = full.snapshotSeq;
    // Compaction keeps the retained events within the buffer
    expect(compacted).toBeGreaterThan(0);
    expect(seqs(full)).toHaveLength(MAX_EVENT_BUFFER + 1 - compacted);
    expect(seqs(full).length).toBeLessThanOrEqual(MAX_EVENT_BUFFER);
    expect(full.droppedGap).toBeUndefined(); // a first connect has nothing to miss
    expect(full.jsxSnapshot.split(",").filter(Boolean)).toHaveLength(compacted);
    expect(seqs(full)[0]).toBe(compacted + 1);

    // A browser at the last compacted event can still resume; one before it cannot
    const edge = store.buildResumeBundle(compacted);
    expect(edge).toMatchObject({ fullReload: false, jsxSnapshot: "" });
    expect(edge.droppedGap).toBeUndefined();
    expect(seqs(edge)[0]).toBe(compacted + 1);
    const behind = store.buildResumeBundle(compacted - 1);
    expect(behind).toMatchObject({
      fullReload: true,
      droppedGap: { fromSeq: compacted, toSeq: compacted },
    });
    expect(behind.jsxSnapshot).toBe(full.jsxSnapshot);
    expect(seqs(behind)[0]).toBe(compacted + 1);
  });

  it("reports whether the snapshot is final", () => {
    const store = storeWithEvents(1);
    store.markJsxFinalized("<Deck/>");
    expect(store.buildResumeBundle(0)).toMatchObject({
      fullReload: true,
      jsxSnapshot: "<Deck/>",
      jsxFinalized: true,
    });
  });

  it("refuses to build a bundle for a conversation that does not exist", () => {
    expect(() => new ConversationStore(createSqliteStorage()).buildResumeBundle(0)).toThrow(
      "Conversation not initialized",
    );
  });
});
