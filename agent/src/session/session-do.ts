import { DurableObject } from "cloudflare:workers";
import type { ExecutionStatus, RunRef } from "../protocol";
import { ConversationCoordinator, type InitParams } from "./conversation-do";

/**
 * Cloudflare Durable Object entrypoint wrapping `ConversationCoordinator`.
 *
 * The Worker talks to it through native DO RPC (typed method calls on the stub); only the
 * WebSocket upgrade still goes through `fetch`, because that is the one thing RPC cannot carry.
 * Uses the WebSocket Hibernation API and SQLite storage (`this.ctx.storage.sql`).
 */
export class ConversationSessionDO extends DurableObject {
  private readonly coordinator: ConversationCoordinator;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.coordinator = new ConversationCoordinator(ctx);
  }

  init(params: InitParams) {
    return this.coordinator.init(params);
  }
  getSnapshot() {
    return this.coordinator.getSnapshot();
  }
  isActiveRun(run: RunRef) {
    return this.coordinator.isActiveRun(run);
  }
  reserveDispatch(messageId: string) {
    return this.coordinator.reserveDispatch(messageId);
  }
  releaseDispatch(previousStatus: ExecutionStatus) {
    this.coordinator.releaseDispatch(previousStatus);
  }
  registerDispatchedRun(params: Parameters<ConversationCoordinator["registerDispatchedRun"]>[0]) {
    return this.coordinator.registerDispatchedRun(params);
  }
  confirmPersistence(params: Parameters<ConversationCoordinator["confirmPersistence"]>[0]) {
    return this.coordinator.confirmPersistence(params);
  }
  markRunCancelled(runId?: number) {
    return this.coordinator.markRunCancelled(runId);
  }
  reconcileCompletedRun(runId: number, attempt: number, conclusion: string | null) {
    return this.coordinator.reconcileCompletedRun(runId, attempt, conclusion);
  }

  override fetch(request: Request): Response {
    const role = request.headers.get("X-Socket-Role");
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    if (role !== "browser" && role !== "runner") {
      return new Response("Missing internal socket role", { status: 400 });
    }
    const { 0: client, 1: server } = new WebSocketPair();
    const intHeader = (name: string) => {
      const raw = request.headers.get(name);
      return raw ? Number.parseInt(raw, 10) : undefined;
    };
    const afterSeq = Number.parseInt(new URL(request.url).searchParams.get("afterSeq") ?? "0", 10);

    this.coordinator.attachSocket(
      server,
      {
        role,
        connectedAt: new Date().toISOString(),
        exp: intHeader("X-Runner-Exp"),
        runId: intHeader("X-Runner-Run-Id"),
        attempt: intHeader("X-Runner-Attempt"),
      },
      Number.isFinite(afterSeq) && afterSeq >= 0 ? afterSeq : 0,
    );
    return new Response(null, { status: 101, webSocket: client });
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    this.coordinator.handleWebSocketMessage(ws, message);
  }

  override webSocketClose(ws: WebSocket): void {
    this.coordinator.handleWebSocketClose(ws);
  }

  override webSocketError(ws: WebSocket): void {
    this.coordinator.handleWebSocketClose(ws);
  }
}
