import * as v from "valibot";
import {
  ClientCommandSchema,
  MAX_WS_MESSAGE_BYTES,
  RunnerToDoMessageSchema,
  byteLengthUtf8,
  type ChatRecord,
  type DoToBrowserMessage,
  type DoToRunnerMessage,
  type ExecutionStatus,
  type PersistenceState,
  type RunRef,
  type SessionState,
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

/** How long a dispatch reservation blocks other dispatches if the Worker never completes it. */
export const DISPATCH_RESERVATION_TTL_MS = 60_000;

export interface InitParams {
  repositoryId: string;
  issueNumber: number;
  issueUrl: string | null;
  title: string;
  targetRepos: string[];
}

export interface ConversationSnapshot {
  state: SessionState;
  jsx: string;
  jsxFinalized: boolean;
  chatMessages: ChatRecord[];
}

type Result<T> = ({ ok: true } & T) | { ok: false; error: string; state: SessionState | null };

function isSameRun(a: RunRef | null, runId: number, attempt: number): boolean {
  return a !== null && a.runId === runId && a.attempt === attempt;
}

function isRunActive(state: SessionState, nowMs: number): boolean {
  if (state.activeRun !== null) {
    return (
      state.status === "dispatching" || state.status === "running" || state.status === "finalizing"
    );
  }
  // A reservation (dispatching without a run yet) expires so a crashed dispatch cannot wedge the conversation.
  return (
    state.status === "dispatching" &&
    nowMs - Date.parse(state.updatedAt) < DISPATCH_RESERVATION_TTL_MS
  );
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

  init(params: InitParams): SessionState {
    return this.store.initConversation(params);
  }

  getSnapshot(): ConversationSnapshot | null {
    const state = this.store.getState();
    if (!state) return null;
    const { jsx, finalized } = this.store.getCurrentJsx();
    return { state, jsx, jsxFinalized: finalized, chatMessages: this.store.listChatMessages() };
  }

  /** Whether a runner presenting these OIDC claims may attach to this conversation. */
  isActiveRun(run: RunRef): boolean {
    const active = this.store.getState()?.activeRun ?? null;
    return (
      active !== null &&
      active.repositoryId === run.repositoryId &&
      isSameRun(active, run.runId, run.attempt)
    );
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

  /**
   * Claim the conversation for a new run BEFORE the Worker dispatches a workflow, so a double
   * click or a still-finalizing run cannot leave an orphaned GitHub Actions run behind.
   */
  reserveDispatch(
    messageId: string,
  ): Result<{ state: SessionState; previousStatus: ExecutionStatus }> {
    const state = this.store.getState();
    if (!state) return { ok: false, error: "not_initialized", state: null };
    // Spec §4.2: At most 1 active run per conversation
    if (isRunActive(state, Date.now())) {
      return { ok: false, error: "run_already_active", state };
    }
    if (!this.store.recordIdempotencyKey(`dispatch:${messageId}`)) {
      return { ok: false, error: "duplicate_dispatch", state };
    }
    const reserved: SessionState = { ...state, status: "dispatching", activeRun: null };
    this.store.saveState(reserved);
    this.broadcastToBrowsers({ type: "state", state: reserved });
    return { ok: true, state: reserved, previousStatus: state.status };
  }

  /** Undo `reserveDispatch` when the workflow dispatch itself failed. */
  releaseDispatch(previousStatus: ExecutionStatus): void {
    const state = this.store.getState();
    if (!state || state.status !== "dispatching" || state.activeRun !== null) return;
    const released: SessionState = { ...state, status: previousStatus };
    this.store.saveState(released);
    this.broadcastToBrowsers({ type: "state", state: released });
  }

  registerDispatchedRun(params: {
    runRef: RunRef;
    initialPromptMessageId: string;
    initialPromptText: string;
  }): Result<{ state: SessionState }> {
    const state = this.store.getState();
    if (!state) return { ok: false, error: "not_initialized", state: null };
    if (state.activeRun !== null && isRunActive(state, Date.now())) {
      return { ok: false, error: "run_already_active", state };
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

  /**
   * Record the outcome of a user-triggered artifact save. `revision` and `run` are what the save
   * was built from; if a newer revision or run has started since, the result is stale and rejected
   * so it never marks (and purges) newer streaming output as saved (Spec §16).
   */
  confirmPersistence(params: {
    revision: number;
    run: RunRef | null;
    persistence: Partial<PersistenceState>;
  }): Result<{ state: SessionState; purged: boolean }> {
    const state = this.store.getState();
    if (!state) return { ok: false, error: "not_initialized", state: null };
    const runChanged =
      state.activeRun !== null &&
      (params.run === null || !isSameRun(state.activeRun, params.run.runId, params.run.attempt));
    if (state.revision !== params.revision || runChanged) {
      return { ok: false, error: "stale_persistence_rejected", state };
    }

    const purged = this.store.purgeTemporaryBuffersIfConfirmed(params.persistence);
    const updated = this.store.getState()!;
    this.broadcastToBrowsers({ type: "state", state: updated });
    return { ok: true, state: updated, purged };
  }

  markRunCancelled(runId?: number): SessionState | null {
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
          detail: "Workflow run cancelled by user",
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
        const persisted = this.store.appendRunEvent({
          eventId: `complete:${msg.runId}:${msg.attempt}`,
          runId: msg.runId,
          attempt: msg.attempt,
          revision: state.revision,
          payload: {
            type: "persistence.update",
            persistence: { sessionSaved: msg.sessionSaved ? "saved" : "failed" },
            checkpointRun: msg.sessionSaved ? state.activeRun : undefined,
          },
        });
        // The workflow still has to upload the durable checkpoint after Claude exits, so the run
        // stays active as "finalizing" until GitHub reports it completed (see reconcileCompletedRun).
        const finalizing = this.store.appendRunEvent({
          eventId: `finalizing:${msg.runId}:${msg.attempt}`,
          runId: msg.runId,
          attempt: msg.attempt,
          revision: state.revision,
          payload: {
            type: "run.status",
            status: "finalizing",
            detail: `Claude Code exited with code ${msg.exitCode}; saving the session checkpoint`,
          },
        });
        for (const { event, duplicate } of [persisted, finalizing]) {
          if (!duplicate) this.broadcastToBrowsers({ type: "event", event });
        }
        const updated: SessionState = { ...this.store.getState()!, runnerConnection: "offline" };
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
