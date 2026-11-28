import * as v from "valibot";
import {
  ClientCommandSchema,
  MAX_WS_MESSAGE_BYTES,
  PersistenceStateSchema,
  RunRefSchema,
  RunnerToDoMessageSchema,
  byteLengthUtf8,
  type DoToBrowserMessage,
  type DoToRunnerMessage,
  type RunRef,
  type SessionState,
  type ViewContext,
} from "../protocol";
import { ConversationStore, type SqlStorageLike } from "./storage";

export interface SocketAttachment {
  role: "browser" | "runner";
  connectedAt: string;
  /** Runner OIDC JWT expiry (Unix epoch seconds). Enforced on every message (Spec §11.3). */
  exp?: number;
  runId?: number;
  attempt?: number;
}

export interface WebSocketLike {
  send(message: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

export interface DurableObjectStateLike {
  storage: {
    sql: SqlStorageLike;
  };
  acceptWebSocket(ws: WebSocketLike, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocketLike[];
}

const PositiveIntSchema = v.pipe(v.number(), v.integer(), v.minValue(1));
const NonNegIntSchema = v.pipe(v.number(), v.integer(), v.minValue(0));
const NonEmptyIdSchema = v.pipe(v.string(), v.minLength(1), v.maxLength(128));

const InitRequestSchema = v.object({
  repositoryId: NonEmptyIdSchema,
  issueNumber: PositiveIntSchema,
  issueUrl: v.optional(v.nullable(v.pipe(v.string(), v.url())), null),
  title: v.optional(v.pipe(v.string(), v.maxLength(256)), ""),
  targetRepos: v.optional(
    v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(200))), v.maxLength(20)),
    () => [],
  ),
});

const DispatchStartSchema = v.object({
  runRef: RunRefSchema,
  initialPromptMessageId: NonEmptyIdSchema,
  initialPromptText: v.pipe(v.string(), v.minLength(1)),
  viewContext: v.optional(
    v.object({
      slideIndex: NonNegIntSchema,
      slideCount: NonNegIntSchema,
      selectedNote: v.optional(v.pipe(v.string(), v.maxLength(512))),
    }),
  ),
});

const PersistenceConfirmSchema = v.object({
  runId: PositiveIntSchema,
  attempt: PositiveIntSchema,
  persistence: v.partial(PersistenceStateSchema),
  checkpointRun: v.optional(RunRefSchema),
  finalStatus: v.optional(v.picklist(["idle", "failed", "cancelled"])),
});

const CancelRunSchema = v.object({
  runId: v.optional(PositiveIntSchema),
  reason: v.optional(v.pipe(v.string(), v.maxLength(256))),
});

function isSameRun(a: RunRef | null, runId: number, attempt: number): boolean {
  return a !== null && a.runId === runId && a.attempt === attempt;
}

/**
 * Per-conversation real-time coordinator backed by a SQLite Durable Object.
 *
 * Responsibilities (Spec §5):
 * - 1 Conversation = 1 DO instance (named server-side from repositoryId + issueNumber).
 * - Uses WebSocket Hibernation API (`acceptWebSocket`, `webSocketMessage`, `webSocketClose`).
 * - Never acts as an Agent Loop, LLM caller, MCP gateway, or long-term database.
 * - Separates connection state (`online`/`offline`) from execution state (`running`/`failed`/etc.).
 * - Rejects stale run/attempt messages and enforces OIDC expiry on runner sockets.
 */
export class ConversationCoordinator {
  private readonly ctx: DurableObjectStateLike;
  private readonly store: ConversationStore;
  private readonly nowSec: () => number;

  constructor(
    ctx: DurableObjectStateLike,
    nowSec: () => number = () => Math.floor(Date.now() / 1000),
  ) {
    this.ctx = ctx;
    this.store = new ConversationStore(ctx.storage.sql);
    this.nowSec = nowSec;
  }

  async handleFetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // Internal HTTP endpoints called exclusively by the Worker via DO binding
    if (request.method === "POST" && url.pathname === "/internal/init") {
      const parsed = v.safeParse(InitRequestSchema, await request.json());
      if (!parsed.success) {
        return Response.json({ error: "invalid_init_payload" }, { status: 400 });
      }
      const state = this.store.initConversation(parsed.output);
      return Response.json({ state });
    }

    if (request.method === "GET" && url.pathname === "/internal/state") {
      const state = this.store.getState();
      if (!state) return Response.json({ error: "not_initialized" }, { status: 404 });
      const currentJsx = this.store.getCurrentJsx();
      return Response.json({
        state,
        jsx: currentJsx.jsx,
        jsxFinalized: currentJsx.finalized,
        chatMessages: this.store.listChatMessages(),
      });
    }

    if (request.method === "POST" && url.pathname === "/internal/dispatch") {
      const parsed = v.safeParse(DispatchStartSchema, await request.json());
      if (!parsed.success) {
        return Response.json({ error: "invalid_dispatch_payload" }, { status: 400 });
      }
      const result = this.registerDispatchedRun(parsed.output);
      if (!result.ok) {
        return Response.json({ error: result.error, state: result.state }, { status: 409 });
      }
      return Response.json({ state: result.state });
    }

    if (request.method === "POST" && url.pathname === "/internal/authorize-runner") {
      const body = (await request.json()) as {
        runId?: number;
        attempt?: number;
        repositoryId?: string;
      };
      const state = this.store.getState();
      if (!state || !state.activeRun) {
        return Response.json({ authorized: false, reason: "no_active_run" }, { status: 403 });
      }
      if (
        state.activeRun.repositoryId !== body.repositoryId ||
        state.activeRun.runId !== body.runId ||
        state.activeRun.attempt !== body.attempt
      ) {
        return Response.json({ authorized: false, reason: "run_mismatch" }, { status: 403 });
      }
      return Response.json({ authorized: true, state });
    }

    if (request.method === "POST" && url.pathname === "/internal/confirm-persistence") {
      const parsed = v.safeParse(PersistenceConfirmSchema, await request.json());
      if (!parsed.success) {
        return Response.json({ error: "invalid_persistence_payload" }, { status: 400 });
      }
      const result = this.confirmPersistence(parsed.output);
      if (!result.ok) {
        return Response.json({ error: result.error }, { status: 409 });
      }
      return Response.json({ state: result.state, purged: result.purged });
    }

    if (request.method === "POST" && url.pathname === "/internal/cancel") {
      const parsed = v.safeParse(CancelRunSchema, await request.json());
      if (!parsed.success) {
        return Response.json({ error: "invalid_cancel_payload" }, { status: 400 });
      }
      const state = this.markRunCancelled(parsed.output.runId, parsed.output.reason);
      if (!state) return Response.json({ error: "not_initialized" }, { status: 404 });
      return Response.json({ state });
    }

    if (request.method === "POST" && url.pathname === "/internal/reconcile-run") {
      const body = (await request.json()) as {
        runId?: number;
        attempt?: number;
        conclusion?: string | null;
      };
      if (typeof body.runId !== "number" || body.runId <= 0) {
        return Response.json({ error: "invalid_reconcile_payload" }, { status: 400 });
      }
      const result = this.reconcileCompletedRun(
        body.runId,
        body.attempt ?? 1,
        body.conclusion ?? null,
      );
      if (!result.ok) {
        return Response.json({ error: result.error }, { status: 409 });
      }
      return Response.json({ state: result.state, reconciled: result.reconciled });
    }

    return Response.json({ error: "not_found" }, { status: 404 });
  }

  /**
   * Attach an already-authenticated WebSocket (upgraded by the Worker after Access/OIDC check).
   */
  attachSocket(ws: WebSocketLike, attachment: SocketAttachment, initialAfterSeq = 0): void {
    const state = this.store.getState();
    if (!state) {
      ws.close(1011, "conversation_not_initialized");
      return;
    }

    if (attachment.role === "runner") {
      if (
        !attachment.runId ||
        !attachment.attempt ||
        !isSameRun(state.activeRun, attachment.runId, attachment.attempt)
      ) {
        ws.close(4003, "unauthorized_run");
        return;
      }
      if (attachment.exp !== undefined && this.nowSec() >= attachment.exp) {
        ws.close(4001, "token_expired");
        return;
      }
      // Close superseded runner sockets for this conversation
      for (const old of this.ctx.getWebSockets("runner")) {
        try {
          old.close(1000, "superseded_by_reconnect");
        } catch {
          // ignore already-closed socket
        }
      }
      this.ctx.acceptWebSocket(ws, ["runner"]);
      ws.serializeAttachment(attachment);

      const updated: SessionState = { ...state, runnerConnection: "online" };
      this.store.saveState(updated);
      this.broadcastToBrowsers({ type: "state", state: updated });
      return;
    }

    this.ctx.acceptWebSocket(ws, ["browser"]);
    ws.serializeAttachment(attachment);
    const bundle = this.store.buildResumeBundle(initialAfterSeq);
    this.sendBrowser(ws, { type: "snapshot", ...bundle });
  }

  /**
   * Hibernation-safe WebSocket message handler.
   */
  handleWebSocketMessage(ws: WebSocketLike, rawMessage: string | ArrayBuffer): void {
    const text = typeof rawMessage === "string" ? rawMessage : new TextDecoder().decode(rawMessage);

    if (byteLengthUtf8(text) > MAX_WS_MESSAGE_BYTES) {
      this.sendErrorAndClose(ws, 1009, "message_too_large");
      return;
    }

    const attachment = ws.deserializeAttachment() as SocketAttachment | null;
    if (!attachment) {
      ws.close(1008, "missing_attachment");
      return;
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      this.sendSocketError(ws, attachment.role, "invalid_json", "Invalid JSON payload");
      return;
    }

    if (attachment.role === "browser") {
      this.handleBrowserMessage(ws, json);
    } else {
      this.handleRunnerMessage(ws, attachment, json);
    }
  }

  handleWebSocketClose(ws: WebSocketLike): void {
    const attachment = ws.deserializeAttachment() as SocketAttachment | null;
    if (!attachment || attachment.role !== "runner") return;

    const remainingRunners = this.ctx.getWebSockets("runner").filter((s) => s !== ws);
    if (remainingRunners.length === 0) {
      const state = this.store.getState();
      if (state && state.runnerConnection !== "offline") {
        // Spec §5.2: Disconnect sets connection offline ONLY; it does NOT mark the Run as failed.
        const updated: SessionState = { ...state, runnerConnection: "offline" };
        this.store.saveState(updated);
        this.broadcastToBrowsers({ type: "state", state: updated });
      }
    }
  }

  registerDispatchedRun(params: {
    runRef: RunRef;
    initialPromptMessageId: string;
    initialPromptText: string;
    viewContext?: ViewContext;
  }): { ok: true; state: SessionState } | { ok: false; error: string; state: SessionState | null } {
    const state = this.store.getState();
    if (!state) {
      return { ok: false, error: "not_initialized", state: null };
    }
    // Spec §4.2: At most 1 active run per conversation
    if (
      state.activeRun !== null &&
      (state.status === "dispatching" ||
        state.status === "running" ||
        state.status === "finalizing")
    ) {
      return { ok: false, error: "run_already_active", state };
    }
    if (!this.store.recordIdempotencyKey(`dispatch:${params.initialPromptMessageId}`)) {
      return { ok: false, error: "duplicate_dispatch", state };
    }

    // Spec §4.2: Record initial prompt in chat history WITHOUT enqueueing into pending_inputs
    // so it is NOT double-sent as both initial dispatch prompt and follow-up stdin input!
    const chatMessage = {
      id: params.initialPromptMessageId,
      role: "user" as const,
      text: params.initialPromptText,
      ackStage: "do_accepted" as const,
      createdAt: new Date().toISOString(),
    };
    this.store.addChatMessage(chatMessage);
    this.broadcastToBrowsers({ type: "chat.append", message: chatMessage });

    const updated: SessionState = {
      ...state,
      activeRun: params.runRef,
      status: "dispatching",
      runnerConnection: "offline",
      persistence: {
        ...state.persistence,
        sessionSaved: "unknown",
        artifactSaved: "unknown",
      },
    };
    this.store.saveState(updated);
    this.broadcastToBrowsers({ type: "state", state: updated });
    return { ok: true, state: updated };
  }

  reconcileCompletedRun(
    runId: number,
    attempt: number,
    conclusion: string | null,
  ): { ok: true; state: SessionState; reconciled: boolean } | { ok: false; error: string } {
    const state = this.store.getState();
    if (!state) return { ok: false, error: "not_initialized" };
    if (
      !state.activeRun ||
      state.activeRun.runId !== runId ||
      state.activeRun.attempt !== attempt
    ) {
      return { ok: true, state, reconciled: false };
    }

    const mappedStatus =
      conclusion === "cancelled" ? "cancelled" : conclusion === "success" ? "idle" : "failed";

    const { event } = this.store.appendRunEvent({
      eventId: `reconcile:${runId}:${attempt}:${mappedStatus}`,
      runId,
      attempt,
      revision: state.revision,
      payload: {
        type: "run.status",
        status: mappedStatus,
        detail: `Reconciled from GitHub Actions API (conclusion: ${conclusion ?? "unknown"})`,
      },
    });
    this.broadcastToBrowsers({ type: "event", event });

    const refreshed = this.store.getState()!;
    const updated: SessionState = {
      ...refreshed,
      status: mappedStatus,
      activeRun: null,
      runnerConnection: "offline",
    };
    this.store.saveState(updated);
    this.broadcastToBrowsers({ type: "state", state: updated });
    return { ok: true, state: updated, reconciled: true };
  }

  confirmPersistence(params: {
    runId: number;
    attempt: number;
    persistence: Partial<SessionState["persistence"]>;
    checkpointRun?: RunRef;
    finalStatus?: "idle" | "failed" | "cancelled";
  }): { ok: true; state: SessionState; purged: boolean } | { ok: false; error: string } {
    const state = this.store.getState();
    if (!state) return { ok: false, error: "not_initialized" };

    // Spec §16: An old run's completion MUST NEVER overwrite a newer active run
    if (state.activeRun && !isSameRun(state.activeRun, params.runId, params.attempt)) {
      return { ok: false, error: "stale_run_completion_rejected" };
    }

    const purged = this.store.purgeTemporaryBuffersIfConfirmed(
      {
        ...state.persistence,
        ...params.persistence,
      },
      params.checkpointRun,
    );

    const refreshed = this.store.getState()!;
    const finalState: SessionState = {
      ...refreshed,
      status: params.finalStatus ?? refreshed.status,
      activeRun:
        params.finalStatus === "idle" ||
        params.finalStatus === "failed" ||
        params.finalStatus === "cancelled"
          ? null
          : refreshed.activeRun,
    };
    this.store.saveState(finalState);
    this.broadcastToBrowsers({ type: "state", state: finalState });
    return { ok: true, state: finalState, purged };
  }

  markRunCancelled(runId?: number, reason?: string): SessionState | null {
    const state = this.store.getState();
    if (!state) return null;
    if (runId !== undefined && state.activeRun && state.activeRun.runId !== runId) {
      return state;
    }

    const active = state.activeRun;
    if (active) {
      const { event } = this.store.appendRunEvent({
        eventId: `cancel:${active.runId}:${active.attempt}:${Date.now()}`,
        runId: active.runId,
        attempt: active.attempt,
        revision: state.revision,
        payload: {
          type: "run.status",
          status: "cancelled",
          detail: reason ?? "Workflow run cancelled by user",
        },
      });
      this.broadcastToBrowsers({ type: "event", event });
    }

    const refreshed = this.store.getState()!;
    const updated: SessionState = {
      ...refreshed,
      status: "cancelled",
      activeRun: null,
      runnerConnection: "offline",
    };
    this.store.saveState(updated);
    for (const r of this.ctx.getWebSockets("runner")) {
      try {
        r.close(1000, "run_cancelled");
      } catch {
        // ignore
      }
    }
    this.broadcastToBrowsers({ type: "state", state: updated });
    return updated;
  }

  private handleBrowserMessage(ws: WebSocketLike, json: unknown): void {
    const parsed = v.safeParse(ClientCommandSchema, json);
    if (!parsed.success) {
      this.sendBrowser(ws, {
        type: "error",
        code: "invalid_command",
        message: "Malformed client command",
      });
      return;
    }

    const cmd = parsed.output;
    const state = this.store.getState();
    if (!state) {
      this.sendBrowser(ws, {
        type: "error",
        code: "not_initialized",
        message: "Conversation not initialized",
      });
      return;
    }

    switch (cmd.type) {
      case "resume": {
        const bundle = this.store.buildResumeBundle(cmd.afterSeq);
        this.sendBrowser(ws, { type: "snapshot", ...bundle });
        break;
      }
      case "input": {
        if (!state.activeRun) {
          this.sendBrowser(ws, {
            type: "error",
            code: "no_active_run",
            message: "No active run; dispatch a new run via HTTP API to continue the conversation.",
          });
          return;
        }
        const enqueued = this.store.enqueuePendingInput(cmd.messageId, cmd.text, cmd.viewContext);
        if (!enqueued.ok) {
          if (enqueued.reason === "queue_full") {
            this.sendBrowser(ws, {
              type: "error",
              code: "input_buffer_full",
              message: "Pending input buffer limit reached",
            });
          }
          return;
        }

        // Emit DO-level acceptance explicitly (Stage 1 of 3-stage ACK, Spec §5.3)
        const { event } = this.store.appendRunEvent({
          eventId: `ack:do:${cmd.messageId}`,
          runId: state.activeRun.runId,
          attempt: state.activeRun.attempt,
          revision: state.revision,
          payload: {
            type: "input.ack",
            messageId: cmd.messageId,
            stage: "do_accepted",
          },
        });
        this.broadcastToBrowsers({ type: "event", event });

        // Forward immediately if runner is online; otherwise stays queued until runner.hello
        this.flushPendingInputsToRunner();
        break;
      }
      case "interrupt": {
        if (!state.activeRun) {
          this.sendBrowser(ws, {
            type: "error",
            code: "no_active_run",
            message: "No active run to interrupt",
          });
          return;
        }
        if (!this.store.recordIdempotencyKey(`interrupt:${cmd.commandId}`)) {
          return;
        }
        const runners = this.ctx.getWebSockets("runner");
        if (runners.length === 0) {
          const { event } = this.store.appendRunEvent({
            eventId: `interrupt:offline:${cmd.commandId}`,
            runId: state.activeRun.runId,
            attempt: state.activeRun.attempt,
            revision: state.revision,
            payload: {
              type: "interrupt.result",
              commandId: cmd.commandId,
              stopped: false,
              resumable: false,
              detail: "Runner is currently offline; use workflow cancellation to stop the CI job.",
            },
          });
          this.broadcastToBrowsers({ type: "event", event });
          return;
        }
        for (const r of runners) {
          this.sendRunner(r, { type: "do.interrupt", commandId: cmd.commandId });
        }
        break;
      }
    }
  }

  private handleRunnerMessage(
    ws: WebSocketLike,
    attachment: SocketAttachment,
    json: unknown,
  ): void {
    // Enforce OIDC expiry continuously (Spec §11.3)
    if (attachment.exp !== undefined && this.nowSec() >= attachment.exp) {
      this.sendRunner(ws, {
        type: "do.reauth_required",
        reason: "OIDC token expired; reconnect with a fresh token",
      });
      ws.close(4001, "token_expired");
      return;
    }

    const parsed = v.safeParse(RunnerToDoMessageSchema, json);
    if (!parsed.success) {
      ws.close(1008, "invalid_runner_message");
      return;
    }

    const msg = parsed.output;
    const state = this.store.getState();
    if (!state || !state.activeRun) {
      ws.close(4003, "no_active_run");
      return;
    }

    // Verify socket identity matches active run
    if (
      attachment.runId !== state.activeRun.runId ||
      attachment.attempt !== state.activeRun.attempt
    ) {
      ws.close(4003, "stale_runner_socket");
      return;
    }

    switch (msg.type) {
      case "runner.hello": {
        if (!isSameRun(state.activeRun, msg.runId, msg.attempt)) {
          ws.close(4003, "run_mismatch");
          return;
        }
        const updated: SessionState = {
          ...state,
          status: "running",
          runnerConnection: "online",
        };
        this.store.saveState(updated);
        this.broadcastToBrowsers({ type: "state", state: updated });
        // Flush any follow-up inputs buffered while CI was booting
        this.flushPendingInputsToRunner();
        break;
      }
      case "runner.event": {
        if (!isSameRun(state.activeRun, msg.runId, msg.attempt)) {
          return;
        }
        const { event, duplicate } = this.store.appendRunEvent({
          eventId: msg.eventId,
          runId: msg.runId,
          attempt: msg.attempt,
          revision: msg.revision,
          payload: msg.payload,
        });
        // ACK ONLY after SQLite persistence succeeds (Spec §5.3)
        this.sendRunner(ws, { type: "do.ack", eventId: msg.eventId, seq: event.seq });
        if (!duplicate) {
          this.broadcastToBrowsers({ type: "event", event });
        }
        break;
      }
      case "runner.input_ack": {
        const { event, duplicate } = this.store.appendRunEvent({
          eventId: `ack:${msg.stage}:${msg.messageId}`,
          runId: state.activeRun.runId,
          attempt: state.activeRun.attempt,
          revision: state.revision,
          payload: {
            type: "input.ack",
            messageId: msg.messageId,
            stage: msg.stage,
          },
        });
        if (!duplicate) {
          this.broadcastToBrowsers({ type: "event", event });
        }
        break;
      }
      case "runner.interrupt_ack": {
        const { event, duplicate } = this.store.appendRunEvent({
          eventId: `interrupt:ack:${msg.commandId}`,
          runId: state.activeRun.runId,
          attempt: state.activeRun.attempt,
          revision: state.revision,
          payload: {
            type: "interrupt.result",
            commandId: msg.commandId,
            stopped: msg.stopped,
            resumable: msg.resumable,
            detail: msg.detail,
          },
        });
        if (!duplicate) {
          this.broadcastToBrowsers({ type: "event", event });
        }
        break;
      }
      case "runner.complete": {
        if (!isSameRun(state.activeRun, msg.runId, msg.attempt)) {
          return;
        }
        this.store.markJsxFinalized(msg.finalJsx);
        const sessionOutcome = msg.sessionSaved ? "saved" : "failed";
        const { event, duplicate } = this.store.appendRunEvent({
          eventId: `complete:${msg.runId}:${msg.attempt}`,
          runId: msg.runId,
          attempt: msg.attempt,
          revision: state.revision,
          payload: {
            type: "persistence.update",
            persistence: { sessionSaved: sessionOutcome },
            checkpointRun: msg.sessionSaved ? state.activeRun : undefined,
          },
        });
        if (!duplicate) {
          this.broadcastToBrowsers({ type: "event", event });
        }
        const refreshed = this.store.getState()!;
        const nextStatus = msg.exitCode === 0 ? "idle" : "failed";
        const updated: SessionState = {
          ...refreshed,
          status: nextStatus,
          activeRun: null,
          runnerConnection: "offline",
        };
        this.store.saveState(updated);
        this.broadcastToBrowsers({ type: "state", state: updated });
        break;
      }
    }
  }

  private flushPendingInputsToRunner(): void {
    const runners = this.ctx.getWebSockets("runner");
    const runner = runners[0];
    if (!runner) return;

    const unsent = this.store.getUnsentPendingInputs();
    for (const item of unsent) {
      this.sendRunner(runner, {
        type: "do.input",
        messageId: item.messageId,
        text: item.text,
        viewContext: item.viewContext,
      });
      this.store.markPendingInputSent(item.messageId);
    }
  }

  private sendBrowser(ws: WebSocketLike, msg: DoToBrowserMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // ignore broken pipe; close event handles cleanup
    }
  }

  private sendRunner(ws: WebSocketLike, msg: DoToRunnerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // ignore broken pipe
    }
  }

  private broadcastToBrowsers(msg: DoToBrowserMessage): void {
    const payload = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets("browser")) {
      try {
        ws.send(payload);
      } catch {
        // ignore broken pipe
      }
    }
  }

  private sendSocketError(
    ws: WebSocketLike,
    role: "browser" | "runner",
    code: string,
    message: string,
  ): void {
    if (role === "browser") {
      this.sendBrowser(ws, { type: "error", code, message });
    } else {
      ws.close(1008, code);
    }
  }

  private sendErrorAndClose(ws: WebSocketLike, code: number, reason: string): void {
    try {
      ws.close(code, reason);
    } catch {
      // ignore
    }
  }
}

/**
 * Cloudflare Durable Object runtime entrypoint wrapping `ConversationCoordinator`.
 * Uses WebSocket Hibernation API and SQLite storage (`this.ctx.storage.sql`).
 */
export class ConversationSessionDO {
  private readonly coordinator: ConversationCoordinator;

  constructor(ctx: DurableObjectState) {
    this.coordinator = new ConversationCoordinator(ctx);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const upgradeHeader = request.headers.get("Upgrade");

    if (upgradeHeader?.toLowerCase() === "websocket") {
      const role = request.headers.get("X-Socket-Role");
      if (role !== "browser" && role !== "runner") {
        return new Response("Missing internal socket role", { status: 400 });
      }
      const pair = new WebSocketPair();
      const client = pair[0];
      const server = pair[1];

      const expHeader = request.headers.get("X-Runner-Exp");
      const runIdHeader = request.headers.get("X-Runner-Run-Id");
      const attemptHeader = request.headers.get("X-Runner-Attempt");
      const afterSeq = Number.parseInt(url.searchParams.get("afterSeq") ?? "0", 10);

      this.coordinator.attachSocket(
        server,
        {
          role,
          connectedAt: new Date().toISOString(),
          exp: expHeader ? Number.parseInt(expHeader, 10) : undefined,
          runId: runIdHeader ? Number.parseInt(runIdHeader, 10) : undefined,
          attempt: attemptHeader ? Number.parseInt(attemptHeader, 10) : undefined,
        },
        Number.isFinite(afterSeq) && afterSeq >= 0 ? afterSeq : 0,
      );

      return new Response(null, { status: 101, webSocket: client });
    }

    return this.coordinator.handleFetch(request);
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    this.coordinator.handleWebSocketMessage(ws, message);
  }

  webSocketClose(ws: WebSocket): void {
    this.coordinator.handleWebSocketClose(ws);
  }

  webSocketError(ws: WebSocket): void {
    this.coordinator.handleWebSocketClose(ws);
  }
}
