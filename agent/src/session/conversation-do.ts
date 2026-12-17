import * as v from "valibot";
import {
  ClientCommandSchema,
  MAX_SESSION_CHECKPOINT_BYTES,
  MAX_WS_MESSAGE_BYTES,
  QUICK_EDIT_ATTEMPT,
  RunnerToDoMessageSchema,
  SESSION_BYTES_HEADER,
  SESSION_CHECKPOINT_CHUNK_BYTES,
  SESSION_CHECKPOINT_RETENTION_MS,
  SESSION_FORMAT,
  SESSION_FORMAT_HEADER,
  SESSION_SHA256_HEADER,
  SHA256_HEX,
  byteLengthUtf8,
  isResumableCheckpoint,
  isRunStreaming,
  type ChatRecord,
  type DoToBrowserMessage,
  type DoToRunnerMessage,
  type PersistenceState,
  type RunEventPayload,
  type RunRef,
  type SessionCheckpoint,
  type SessionSave,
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
    /** Wake the DO (its `alarm()`) at this epoch ms, replacing any alarm already set. */
    setAlarm(scheduledTime: number): unknown;
  };
  acceptWebSocket(ws: WebSocketLike, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocketLike[];
}

/** How long a dispatch reservation blocks other dispatches if the Worker never completes it. */
const DISPATCH_RESERVATION_TTL_MS = 60_000;

/** A quick edit's deck goes out in `jsx.delta` events of at most this many characters. */
const QUICK_EDIT_CHUNK_CHARS = 32 * 1024;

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

type Result<T> = ({ ok: true } & T) | { ok: false; error: string };

/**
 * Headers the Worker sets on a checkpoint request it forwards, from the runner's verified OIDC
 * claims (it forwards nothing else the client sent).
 */
export const RUNNER_REPOSITORY_ID_HEADER = "X-Runner-Repository-Id";
export const RUNNER_RUN_ID_HEADER = "X-Runner-Run-Id";
export const RUNNER_ATTEMPT_HEADER = "X-Runner-Attempt";

function errorResponse(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

/** What a run's completion report says of its session, given what the DO holds. */
function sessionSaveOnCompletion(
  state: SessionState,
  msg: { runId: number; attempt: number; sessionCheckpoint: "uploaded" | "failed" | "none" },
): SessionSave {
  if (msg.sessionCheckpoint === "none") return "none";
  const pending = state.pendingCheckpoint;
  return pending && isSameRun(pending.run, msg.runId, msg.attempt) ? "pending" : "failed";
}

/** The run a forwarded request speaks for; anything missing simply matches no active run. */
function runFromHeaders(headers: Headers): RunRef {
  return {
    repositoryId: headers.get(RUNNER_REPOSITORY_ID_HEADER) ?? "",
    runId: Number(headers.get(RUNNER_RUN_ID_HEADER)),
    attempt: Number(headers.get(RUNNER_ATTEMPT_HEADER)),
  };
}

function isSameRun(a: RunRef | null, runId: number, attempt: number): boolean {
  return a !== null && a.runId === runId && a.attempt === attempt;
}

/** A run's runner may (re)connect until it reports completion; after that the run is finalizing. */
function acceptsRunner(state: SessionState, runId: number, attempt: number): boolean {
  return isSameRun(state.activeRun, runId, attempt) && state.status !== "finalizing";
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

  getState(): SessionState | null {
    return this.currentState();
  }

  getSnapshot(): ConversationSnapshot | null {
    const state = this.currentState();
    if (!state) return null;
    const { jsx, finalized } = this.store.getCurrentJsx();
    return { state, jsx, jsxFinalized: finalized, chatMessages: this.store.listChatMessages() };
  }

  /** Whether a runner presenting these OIDC claims may attach to this conversation. */
  isActiveRun(run: RunRef): boolean {
    const state = this.store.getState();
    return (
      state !== null &&
      acceptsRunner(state, run.runId, run.attempt) &&
      state.activeRun?.repositoryId === run.repositoryId
    );
  }

  /**
   * The runner's Claude Code session checkpoint, for the active run only (the Worker has verified
   * its OIDC token): GET restores the latest one (204: there is none), PUT replaces it, DELETE
   * drops it. The bytes are a gzipped archive that nothing here opens.
   */
  async handleSessionRequest(request: Request): Promise<Response> {
    const run = runFromHeaders(request.headers);
    if (!this.isActiveRun(run)) return errorResponse(403, "runner_not_authorized_for_conversation");
    switch (request.method) {
      case "GET":
        return this.readSessionCheckpoint();
      case "PUT":
        return this.writeSessionCheckpoint(run, request);
      case "DELETE":
        return this.dropSessionCheckpoint();
      default:
        return errorResponse(405, "method_not_allowed");
    }
  }

  /**
   * Drop what nobody will use: a pending upload whose run is over without being promoted, or that
   * outlived the retention period, and the checkpoint once nobody has replaced it for that long.
   */
  expireSessionCheckpoint(): void {
    const state = this.store.getState();
    if (!state) return;
    const now = this.nowSec() * 1000;
    // An upload in progress writes a generation not yet named anywhere: look again later.
    if (this.checkpointUploadInProgress) {
      this.ctx.storage.setAlarm(now + 60 * 60 * 1000);
      return;
    }
    const pending = state.pendingCheckpoint;
    const keepPending =
      pending !== null &&
      isSameRun(state.activeRun, pending.run.runId, pending.run.attempt) &&
      now < pending.savedAt + SESSION_CHECKPOINT_RETENTION_MS;
    // A run in progress may be about to restore the checkpoint (it was told there is one): keep it
    // and look again once the run is surely over (its agent job times out within the hour).
    const occupied = this.isOccupied(state);
    const current = state.lastCheckpoint;
    const keepCurrent =
      current !== null && (occupied || now < current.savedAt + SESSION_CHECKPOINT_RETENTION_MS);
    this.saveCheckpoints({
      ...state,
      lastCheckpoint: keepCurrent ? current : null,
      pendingCheckpoint: keepPending ? pending : null,
    });
    if (occupied && keepCurrent) this.ctx.storage.setAlarm(now + 60 * 60 * 1000);
  }

  /** Wake the DO when the first stored checkpoint (current or pending) is due to expire. */
  private scheduleCheckpointExpiry(state: SessionState): void {
    const dues = [state.lastCheckpoint, state.pendingCheckpoint]
      .filter((c) => c !== null)
      .map((c) => c.savedAt + SESSION_CHECKPOINT_RETENTION_MS);
    if (dues.length > 0) this.ctx.storage.setAlarm(Math.min(...dues));
  }

  /**
   * What a run's end does to the session checkpoints: its pending upload becomes the checkpoint
   * if the run succeeded, and is discarded otherwise (as is any other pending one).
   */
  private settleSessionCheckpoint(
    state: SessionState,
    run: RunRef,
    succeeded: boolean,
  ): Partial<SessionState> {
    const pending = state.pendingCheckpoint;
    const own = pending !== null && isSameRun(pending.run, run.runId, run.attempt);
    if (succeeded && own) {
      // This run was handed the deck as it then was (see the Worker's continue), so its session
      // has seen any quick edit made before it.
      return {
        lastCheckpoint: pending,
        pendingCheckpoint: null,
        deckEditedSinceCheckpoint: false,
        persistence: { ...state.persistence, sessionSaved: "saved" },
      };
    }
    return {
      pendingCheckpoint: null,
      deckEditedSinceCheckpoint: this.deckMovedPastCheckpoint(state, run),
      persistence: own ? { ...state.persistence, sessionSaved: "discarded" } : state.persistence,
    };
  }

  /** Save `next` and drop the chunks of every generation it no longer names. */
  private saveCheckpoints(next: SessionState): SessionState {
    const saved = this.saveAndBroadcast(next);
    this.store.deleteCheckpointChunksExcept(
      saved.lastCheckpoint?.generation ?? 0,
      saved.pendingCheckpoint?.generation ?? 0,
    );
    this.scheduleCheckpointExpiry(saved);
    return saved;
  }

  private readSessionCheckpoint(): Response {
    const checkpoint = this.store.getState()!.lastCheckpoint;
    // A Claude Code session from before Pi is never served: Pi cannot resume it, and the Worker
    // hands the next run the deck instead. The next saved session replaces it.
    if (!isResumableCheckpoint(checkpoint)) return new Response(null, { status: 204 });
    // Read in one go, so a checkpoint replaced meanwhile can never be served half old, half new.
    const chunks = this.store.readCheckpointChunks(checkpoint.generation);
    return new Response(new Blob(chunks as BlobPart[]), {
      headers: {
        "Content-Type": "application/gzip",
        [SESSION_SHA256_HEADER]: checkpoint.sha256,
        [SESSION_BYTES_HEADER]: String(checkpoint.bytes),
      },
    });
  }

  /** Drop every stored session: the runner found its own would never fit. */
  private dropSessionCheckpoint(): Response {
    if (this.checkpointUploadInProgress) return errorResponse(409, "checkpoint_upload_in_progress");
    this.saveCheckpoints({
      ...this.store.getState()!,
      lastCheckpoint: null,
      pendingCheckpoint: null,
    });
    return new Response(null, { status: 204 });
  }

  private checkpointUploadInProgress = false;

  /**
   * Store the body as a new generation of chunks and make it the run's pending checkpoint only
   * once all of it is in, the size matches and the run is still the active one. It replaces any
   * earlier pending one; the checkpoint served stays until the run succeeds (see
   * reconcileCompletedRun), and whatever went wrong leaves nothing of the new one behind.
   */
  private async writeSessionCheckpoint(run: RunRef, request: Request): Promise<Response> {
    const sha256 = request.headers.get(SESSION_SHA256_HEADER) ?? "";
    const bytes = Number(request.headers.get(SESSION_BYTES_HEADER));
    if (!SHA256_HEX.test(sha256) || !Number.isSafeInteger(bytes) || bytes < 1 || !request.body) {
      return errorResponse(400, "invalid_checkpoint_upload");
    }
    if (bytes > MAX_SESSION_CHECKPOINT_BYTES) {
      return errorResponse(413, "session_checkpoint_too_large");
    }
    // Only a session the runner can resume is kept: an older runner's archive is not one.
    if (request.headers.get(SESSION_FORMAT_HEADER) !== SESSION_FORMAT) {
      return errorResponse(400, "unsupported_checkpoint_format");
    }
    if (this.checkpointUploadInProgress) return errorResponse(409, "checkpoint_upload_in_progress");
    this.checkpointUploadInProgress = true;

    const before = this.store.getState()!;
    const current = before.lastCheckpoint?.generation ?? 0;
    const pending = before.pendingCheckpoint?.generation ?? 0;
    const generation = Math.max(current, pending) + 1;
    let committed = false;
    try {
      // Leftovers of an upload that never finished (the DO was evicted mid-way).
      this.store.deleteCheckpointChunksExcept(current, pending);
      const received = await this.storeCheckpointChunks(generation, request.body, bytes);
      if (received !== bytes) return errorResponse(400, "checkpoint_size_mismatch");
      // The run may have been cancelled or completed while the body streamed in.
      if (!this.isActiveRun(run)) {
        return errorResponse(403, "runner_not_authorized_for_conversation");
      }
      const checkpoint: SessionCheckpoint = {
        run,
        generation,
        bytes,
        sha256,
        savedAt: this.nowSec() * 1000,
        format: SESSION_FORMAT,
      };
      this.saveCheckpoints({ ...this.store.getState()!, pendingCheckpoint: checkpoint });
      committed = true;
      return Response.json({ ok: true, generation });
    } catch {
      return errorResponse(400, "checkpoint_upload_failed");
    } finally {
      if (!committed) this.store.deleteCheckpointGeneration(generation);
      this.checkpointUploadInProgress = false;
    }
  }

  /**
   * Write `body` as `generation`'s chunks. Returns how many bytes arrived, stopping as soon as
   * there are more than `expected`.
   */
  private async storeCheckpointChunks(
    generation: number,
    body: ReadableStream<Uint8Array>,
    expected: number,
  ): Promise<number> {
    const reader = body.getReader();
    const pending = new Uint8Array(SESSION_CHECKPOINT_CHUNK_BYTES);
    let filled = 0;
    let idx = 0;
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > expected) {
        await reader.cancel();
        return received;
      }
      for (let offset = 0; offset < value.byteLength;) {
        const take = Math.min(pending.byteLength - filled, value.byteLength - offset);
        pending.set(value.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        if (filled === pending.byteLength) {
          this.store.writeCheckpointChunk(generation, idx++, pending);
          filled = 0;
        }
      }
    }
    if (filled > 0) this.store.writeCheckpointChunk(generation, idx, pending.subarray(0, filled));
    return received;
  }

  /**
   * Attach an already-authenticated WebSocket (upgraded by the Worker after Access/OIDC check).
   */
  attachSocket(ws: WebSocketLike, attachment: SocketAttachment, initialAfterSeq = 0): void {
    const state = this.currentState();
    if (!state) {
      ws.close(1011, "conversation_not_initialized");
      return;
    }

    if (attachment.role === "runner") {
      if (
        !attachment.runId ||
        !attachment.attempt ||
        !acceptsRunner(state, attachment.runId, attachment.attempt)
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

      this.saveAndBroadcast({ ...state, runnerConnection: "online" });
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
        this.saveAndBroadcast({ ...state, runnerConnection: "offline" });
      }
    }
  }

  /**
   * Whether a run occupies the conversation, so a new dispatch must wait. The status alone says
   * so: a reservation sets "dispatching" or "editing" (undone by currentState() once it expires,
   * or by a cancel), and an attached run stays "dispatching", "running" or "finalizing" until it
   * ends.
   */
  private isOccupied(state: SessionState): boolean {
    return (
      isRunStreaming(state.status) || state.status === "finalizing" || state.status === "editing"
    );
  }

  /**
   * The stored state, after undoing a reservation whose Worker did not come back in time (it died
   * or stalled between reserving and attaching), so the conversation does not sit in
   * "dispatching" with no run. Its late attach is refused (see registerDispatchedRun).
   * While a reservation is live nothing else writes the status, so it is still "dispatching".
   */
  private currentState(): SessionState | null {
    const state = this.store.getState();
    const reservation = this.store.getDispatchReservation();
    if (!state || !reservation || Date.now() < reservation.expiresAt) return state;
    this.store.clearDispatchReservation();
    return this.saveAndBroadcast({ ...state, status: reservation.previousStatus });
  }

  /**
   * Claim the conversation for a new run BEFORE the Worker dispatches a workflow, so a double
   * click or a still-finalizing run cannot leave an orphaned GitHub Actions run behind. A quick
   * edit claims it the same way ("editing"), so it never overlaps a run or another quick edit.
   */
  reserveDispatch(
    messageId: string,
    status: "dispatching" | "editing" = "dispatching",
  ): Result<object> {
    const state = this.currentState();
    if (!state) return { ok: false, error: "not_initialized" };
    // Spec §4.2: At most 1 active run per conversation
    if (this.isOccupied(state)) return { ok: false, error: "run_already_active" };
    // The message becomes the run's queued instruction, so it must not reuse an input's id either.
    if (
      this.store.hasIdempotencyKey(`input:${messageId}`) ||
      !this.store.recordIdempotencyKey(`dispatch:${messageId}`)
    ) {
      return { ok: false, error: "duplicate_dispatch" };
    }
    this.store.setDispatchReservation({
      messageId,
      previousStatus: state.status,
      expiresAt: Date.now() + DISPATCH_RESERVATION_TTL_MS,
      unstoppedRun: null,
    });
    this.saveAndBroadcast({ ...state, status, activeRun: null });
    return { ok: true };
  }

  /** Undo `reserveDispatch(messageId)` when the workflow dispatch itself failed. */
  releaseDispatch(messageId: string): void {
    const reservation = this.store.getDispatchReservation();
    const state = this.store.getState();
    // After a cancel or expiry the reservation is gone, so the status set since then stays.
    if (!state || reservation?.messageId !== messageId) return;
    this.store.clearDispatchReservation();
    this.saveAndBroadcast({ ...state, status: reservation.previousStatus });
  }

  /**
   * Keep `messageId`'s claim on a workflow it could not attach and GitHub would not stop, so a
   * cancel while the claim lasts can still stop it (see markRunCancelled).
   */
  holdDispatchForUnstoppedRun(messageId: string, runRef: RunRef): void {
    const reservation = this.store.getDispatchReservation();
    if (reservation?.messageId !== messageId) return;
    this.store.setDispatchReservation({ ...reservation, unstoppedRun: runRef });
  }

  /**
   * Attach the dispatched run. Only the dispatch holding a live claim may: one that was
   * released, cancelled, replaced, or that outlived its claim (the page has already gone back to
   * the previous status) is refused, and the Worker stops its workflow.
   */
  registerDispatchedRun(params: {
    runRef: RunRef;
    initialPromptMessageId: string;
    initialPromptText: string;
    /** What the run is told, when it says more than the chat shows (see the Worker's continue). */
    instructionText?: string;
  }): Result<{ state: SessionState }> {
    const state = this.currentState();
    if (!state) return { ok: false, error: "not_initialized" };
    if (this.store.getDispatchReservation()?.messageId !== params.initialPromptMessageId) {
      return { ok: false, error: "dispatch_withdrawn" };
    }
    this.store.clearDispatchReservation();

    // The instruction is not a workflow input (those are printed in the public run log): it is
    // queued here and reaches the runner after its hello, ahead of anything else, exactly once.
    const chatMessage = {
      id: params.initialPromptMessageId,
      role: "user" as const,
      text: params.initialPromptText,
      ackStage: "do_accepted" as const,
      createdAt: new Date().toISOString(),
    };
    this.store.addChatMessage(chatMessage);
    this.store.enqueueRunInstruction(
      params.initialPromptMessageId,
      params.instructionText ?? params.initialPromptText,
    );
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
    return { ok: true, state: this.saveAndBroadcast(updated) };
  }

  /**
   * Apply a quick edit made under `messageId`'s "editing" claim, all at once: the instruction as a
   * chat message, the new deck as `jsx.reset` + `jsx.delta`s, the summary as assistant text, then
   * the status the claim found. Its events carry QUICK_EDIT_ATTEMPT and the new revision as their
   * runId; no run is attached, so nothing polls GitHub or cancels a workflow for it. A claim that
   * was cancelled or expired meanwhile is refused and the deck stays as it was.
   */
  commitQuickEdit(params: {
    messageId: string;
    prompt: string;
    jsx: string;
    summary: string;
  }): Result<{ state: SessionState }> {
    const state = this.currentState();
    if (!state) return { ok: false, error: "not_initialized" };
    const reservation = this.store.getDispatchReservation();
    if (reservation?.messageId !== params.messageId) {
      return { ok: false, error: "dispatch_withdrawn" };
    }
    this.store.clearDispatchReservation();

    const chatMessage = {
      id: params.messageId,
      role: "user" as const,
      text: params.prompt,
      ackStage: "do_accepted" as const,
      createdAt: new Date().toISOString(),
    };
    this.store.addChatMessage(chatMessage);
    this.broadcastToBrowsers({ type: "chat.append", message: chatMessage });

    const revision = state.revision + 1;
    const append = (payload: RunEventPayload) => {
      const { event } = this.store.appendRunEvent({
        // The claim is spent below, so one quick edit's events are never written twice.
        eventId: `quick:${params.messageId}:${this.store.getState()!.lastSeq}`,
        runId: revision,
        attempt: QUICK_EDIT_ATTEMPT,
        revision,
        payload,
      });
      this.broadcastToBrowsers({ type: "event", event });
    };
    append({ type: "jsx.reset", reason: "quick_edit" });
    for (let at = 0; at < params.jsx.length; at += QUICK_EDIT_CHUNK_CHARS) {
      append({ type: "jsx.delta", text: params.jsx.slice(at, at + QUICK_EDIT_CHUNK_CHARS) });
    }
    this.store.markJsxFinalized(params.jsx);
    append({ type: "text.delta", text: params.summary });
    append({
      type: "run.status",
      status: reservation.previousStatus,
      detail: "Quick edit applied",
    });

    const refreshed = this.store.getState()!;
    const updated = this.saveAndBroadcast({
      ...refreshed,
      // The saved artifact no longer matches the deck.
      persistence: { ...refreshed.persistence, artifactSaved: "unknown" },
      deckEditedSinceCheckpoint: true,
    });
    return { ok: true, state: updated };
  }

  /** Settle the active run from GitHub's view of the workflow once it has completed. */
  reconcileCompletedRun(
    runId: number,
    attempt: number,
    conclusion: string | null,
  ): Result<{ state: SessionState }> {
    const state = this.store.getState();
    if (!state) return { ok: false, error: "not_initialized" };
    if (!isSameRun(state.activeRun, runId, attempt)) return { ok: true, state };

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

    // Only a successful run's session is resumed: GitHub's conclusion includes threat detection.
    const refreshed = this.store.getState()!;
    const updated = this.saveCheckpoints({
      ...refreshed,
      ...this.settleSessionCheckpoint(refreshed, state.activeRun!, mappedStatus === "idle"),
      status: mappedStatus,
      activeRun: null,
      runnerConnection: "offline",
    });
    return { ok: true, state: updated };
  }

  /**
   * Whether, once `run` has ended, the deck may be ahead of what the checkpoint's session saw: the
   * checkpoint is another run's (this one's save failed or never happened), so the next run must
   * be handed the deck. Without a checkpoint it is handed the deck anyway.
   */
  private deckMovedPastCheckpoint(state: SessionState, run: RunRef): boolean | undefined {
    const checkpoint = state.lastCheckpoint;
    if (checkpoint && !isSameRun(checkpoint.run, run.runId, run.attempt)) return true;
    return state.deckEditedSinceCheckpoint;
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
    if (!state) return { ok: false, error: "not_initialized" };
    const runChanged =
      state.activeRun !== null &&
      (params.run === null || !isSameRun(state.activeRun, params.run.runId, params.run.attempt));
    if (state.revision !== params.revision || runChanged) {
      return { ok: false, error: "stale_persistence_rejected" };
    }

    const { state: updated, purged } = this.store.purgeTemporaryBuffersIfConfirmed(
      params.persistence,
    )!;
    this.broadcastToBrowsers({ type: "state", state: updated });
    return { ok: true, state: updated, purged };
  }

  /**
   * Cancel the active run (or the dispatch still being made). `cancelled` says whether there was
   * anything to cancel. `cancelledRun` is the workflow to stop, which can differ from the one the
   * caller saw: a dispatch that attached in between, or the unstopped workflow a claim was held
   * for. The Worker then cancels that workflow too.
   */
  markRunCancelled(
    runId?: number,
  ): { state: SessionState; cancelled: boolean; cancelledRun: RunRef | null } | null {
    const state = this.currentState();
    if (!state) return null;
    // A cancel aimed at a particular run never touches anything newer (including a reservation),
    // and with nothing attached and nothing in progress (a live claim reads as "dispatching")
    // there is nothing to cancel. An in-progress status with no run behind it is a stuck
    // conversation, and cancelling is its way out.
    const nothingToCancel = state.activeRun === null && !this.isOccupied(state);
    if ((runId !== undefined && state.activeRun?.runId !== runId) || nothingToCancel) {
      return { state, cancelled: false, cancelledRun: null };
    }

    const active = state.activeRun;
    const heldRun = this.store.getDispatchReservation()?.unstoppedRun ?? null;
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

    for (const r of this.ctx.getWebSockets("runner")) {
      try {
        r.close(1000, "run_cancelled");
      } catch {
        // ignore
      }
    }
    // A dispatch still in flight loses its claim, so it cannot attach (see registerDispatchedRun).
    this.store.clearDispatchReservation();
    const refreshed = this.store.getState()!;
    const updated = this.saveCheckpoints({
      ...refreshed,
      ...(active ? this.settleSessionCheckpoint(refreshed, active, false) : {}),
      status: "cancelled",
      activeRun: null,
      runnerConnection: "offline",
    });
    return { state: updated, cancelled: true, cancelledRun: active ?? heldRun };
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
        // Only a run that is still streaming takes input; a finalizing run's Pi has exited.
        if (!state.activeRun || !isRunStreaming(state.status)) {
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
      case "close": {
        // The bridge ends Pi once its reply is done; a finalizing run's Pi has already exited.
        if (!state.activeRun || !isRunStreaming(state.status)) {
          this.sendBrowser(ws, {
            type: "error",
            code: "no_active_run",
            message: "No live run to end",
          });
          return;
        }
        const runners = this.ctx.getWebSockets("runner");
        if (runners.length === 0) {
          this.sendBrowser(ws, {
            type: "error",
            code: "runner_offline",
            message: "The runner is not connected yet; end the run once it is, or stop it instead.",
          });
          return;
        }
        if (!this.store.recordIdempotencyKey(`close:${cmd.commandId}`)) {
          return;
        }
        for (const r of runners) {
          this.sendRunner(r, { type: "do.close", commandId: cmd.commandId });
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
    // After runner.complete the run only waits for GitHub; a late hello must not revive it.
    if (state.status === "finalizing") {
      ws.close(4003, "run_completed");
      return;
    }

    switch (msg.type) {
      case "runner.hello": {
        if (!isSameRun(state.activeRun, msg.runId, msg.attempt)) {
          ws.close(4003, "run_mismatch");
          return;
        }
        this.saveAndBroadcast({ ...state, status: "running", runnerConnection: "online" });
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
            persistence: { sessionSaved: sessionSaveOnCompletion(state, msg) },
          },
        });
        // The relay uploaded the session before sending this, but the workflow still runs its
        // closing jobs (threat detection among them), so the run stays active as "finalizing"
        // until GitHub reports how it ended (see reconcileCompletedRun).
        const finalizing = this.store.appendRunEvent({
          eventId: `finalizing:${msg.runId}:${msg.attempt}`,
          runId: msg.runId,
          attempt: msg.attempt,
          revision: state.revision,
          payload: {
            type: "run.status",
            status: "finalizing",
            detail: `Pi exited with code ${msg.exitCode}; waiting for the workflow to finish`,
          },
        });
        for (const { event, duplicate } of [persisted, finalizing]) {
          if (!duplicate) this.broadcastToBrowsers({ type: "event", event });
        }
        this.saveAndBroadcast({
          ...this.store.getState()!,
          runnerConnection: "offline",
          // The bridge stages a deck it wrote for the workflow's slides.jsx artifact.
          lastDeckRun: msg.finalJsx?.trim() ? state.activeRun : state.lastDeckRun,
        });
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

  private saveAndBroadcast(state: SessionState): SessionState {
    const saved = this.store.saveState(state);
    this.broadcastToBrowsers({ type: "state", state: saved });
    return saved;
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
