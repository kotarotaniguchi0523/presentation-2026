import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { MAX_EVENT_BUFFER } from "../src/protocol";
import {
  ConversationCoordinator,
  type DurableObjectStateLike,
  type WebSocketLike,
} from "../src/session/conversation-do";
import type { SqlStorageLike } from "../src/session/storage";

/**
 * Real SQLite adapter using Node 22's built-in `node:sqlite` (`DatabaseSync`),
 * exercising the exact SQL queries used by Cloudflare's SQLite-backed Durable Object.
 */
function createNodeSqliteAdapter(): SqlStorageLike {
  const db = new DatabaseSync(":memory:");
  return {
    exec(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      const isSelect = /^\s*SELECT\b/i.test(query);
      if (isSelect) {
        const rows = stmt.all(...(bindings as never[])) as Record<string, unknown>[];
        return {
          toArray: () => rows,
          one: () => {
            if (!rows[0]) throw new Error("Expected 1 row");
            return rows[0];
          },
        };
      }
      stmt.run(...(bindings as never[]));
      return {
        toArray: () => [],
        one: () => {
          throw new Error("Non-SELECT statement");
        },
      };
    },
  };
}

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
  const sql = createNodeSqliteAdapter();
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

    const dispatch = coord.registerDispatchedRun({
      runRef: { repositoryId: "repo-123", runId: 1001, attempt: 1 },
      initialPromptMessageId: "msg-init",
      initialPromptText: "Create initial deck",
    });
    expect(dispatch.ok).toBe(true);

    // Prevent concurrent double dispatch (Spec §4.2 & §16)
    const dupDispatch = coord.registerDispatchedRun({
      runRef: { repositoryId: "repo-123", runId: 1002, attempt: 1 },
      initialPromptMessageId: "msg-init-2",
      initialPromptText: "Second concurrent run",
    });
    expect(dupDispatch.ok).toBe(false);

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

    // Runner receives ONLY the buffered follow-up input (NOT msg-init!)
    const runnerMsgs = runnerWs.parsedMessages<{ type: string; messageId?: string }>();
    const doInputs = runnerMsgs.filter((m) => m.type === "do.input");
    expect(doInputs.length).toBe(1);
    expect(doInputs[0]?.messageId).toBe("msg-followup-1");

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

  it("compacts SQLite chunks, supports afterSeq browser resume, rejects stale runs, and preserves buffers if artifact save fails", async () => {
    const { ctx } = createMockDoState();
    const coord = new ConversationCoordinator(ctx, () => 1_700_000_000);

    coord.init({
      repositoryId: "repo-123",
      issueNumber: 7,
      issueUrl: null,
      title: "Compaction Test",
      targetRepos: [],
    });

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

    // Runner completion keeps the run active as "finalizing" until GitHub reports the workflow done,
    // because the durable checkpoint is uploaded after Claude exits.
    coord.handleWebSocketMessage(
      runnerWs,
      JSON.stringify({
        type: "runner.complete",
        runId: 2001,
        attempt: 1,
        exitCode: 0,
        sessionSaved: true,
        finalJsx: reconstructed,
      }),
    );
    const finalizing = coord.getSnapshot()!.state;
    expect(finalizing.status).toBe("finalizing");
    expect(finalizing.activeRun?.runId).toBe(2001);
    expect(finalizing.lastCheckpointRun?.runId).toBe(2001);
    expect(coord.reserveDispatch("too-early")).toMatchObject({
      ok: false,
      error: "run_already_active",
    });

    const reconciled = coord.reconcileCompletedRun(2001, 1, "success");
    expect(reconciled.ok && reconciled.state.status).toBe("idle");
    expect(reconciled.ok && reconciled.state.activeRun).toBeNull();
    const revision = coord.getSnapshot()!.state.revision;

    // Failed artifact save MUST NOT purge temporary buffers (Spec §5.1 & §16)
    const failedSave = coord.confirmPersistence({
      revision,
      run: null,
      persistence: { sessionSaved: "saved", artifactSaved: "failed" },
    });
    expect(failedSave.ok).toBe(true);
    if (failedSave.ok) {
      expect(failedSave.purged).toBe(false);
    }

    // Confirmed artifact save purges temporary chunks cleanly
    const okSave = coord.confirmPersistence({
      revision,
      run: null,
      persistence: {
        sessionSaved: "saved",
        artifactSaved: "saved",
        artifactId: "art-1",
        artifactUrl: "https://github.com/owner/central/issues/7",
        artifactChecksum: "abc123",
      },
    });
    expect(okSave.ok).toBe(true);
    if (okSave.ok) {
      expect(okSave.purged).toBe(true);
      expect(okSave.state.lastCheckpointRun?.runId).toBe(2001);
      expect(okSave.state.status).toBe("idle");
    }

    // Reserving locks out a second dispatch (double click) before any workflow is started
    const reservation = coord.reserveDispatch("init-7-run2");
    expect(reservation.ok).toBe(true);
    expect(coord.reserveDispatch("init-7-run2-dup")).toMatchObject({ ok: false });
    expect(coord.reserveDispatch("init-7-run2")).toMatchObject({ ok: false });

    // Subsequent continuation run attaches cleanly and rejects a save built before it started
    const nextRun = coord.registerDispatchedRun({
      runRef: { repositoryId: "repo-123", runId: 2002, attempt: 1 },
      initialPromptMessageId: "init-7-run2",
      initialPromptText: "Refine slide 1",
    });
    expect(nextRun.ok).toBe(true);
    const staleConfirm = coord.confirmPersistence({
      revision,
      run: null,
      persistence: { artifactSaved: "saved" },
    });
    expect(staleConfirm.ok).toBe(false);
  });

  it("releases a dispatch reservation when the workflow dispatch fails", () => {
    const { ctx } = createMockDoState();
    const coord = new ConversationCoordinator(ctx);
    coord.init({
      repositoryId: "repo-1",
      issueNumber: 3,
      issueUrl: null,
      title: "T",
      targetRepos: [],
    });
    const reservation = coord.reserveDispatch("m-1");
    expect(reservation.ok && reservation.state.status).toBe("dispatching");
    coord.releaseDispatch("idle");
    expect(coord.getSnapshot()!.state.status).toBe("idle");
    expect(coord.reserveDispatch("m-2").ok).toBe(true);
  });
});
