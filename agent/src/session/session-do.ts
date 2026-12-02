import { DurableObject } from "cloudflare:workers";
import { ConversationCoordinator } from "./conversation-do";

type Args<K extends keyof ConversationCoordinator> = ConversationCoordinator[K] extends (
  ...args: infer A
) => unknown
  ? A
  : never;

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

  init(...args: Args<"init">) {
    return this.coordinator.init(...args);
  }
  getState() {
    return this.coordinator.getState();
  }
  getSnapshot() {
    return this.coordinator.getSnapshot();
  }
  isActiveRun(...args: Args<"isActiveRun">) {
    return this.coordinator.isActiveRun(...args);
  }
  reserveDispatch(...args: Args<"reserveDispatch">) {
    return this.coordinator.reserveDispatch(...args);
  }
  releaseDispatch(...args: Args<"releaseDispatch">) {
    this.coordinator.releaseDispatch(...args);
  }
  holdDispatchForUnstoppedRun(...args: Args<"holdDispatchForUnstoppedRun">) {
    this.coordinator.holdDispatchForUnstoppedRun(...args);
  }
  registerDispatchedRun(...args: Args<"registerDispatchedRun">) {
    return this.coordinator.registerDispatchedRun(...args);
  }
  commitQuickEdit(...args: Args<"commitQuickEdit">) {
    return this.coordinator.commitQuickEdit(...args);
  }
  confirmPersistence(...args: Args<"confirmPersistence">) {
    return this.coordinator.confirmPersistence(...args);
  }
  markRunCancelled(...args: Args<"markRunCancelled">) {
    return this.coordinator.markRunCancelled(...args);
  }
  reconcileCompletedRun(...args: Args<"reconcileCompletedRun">) {
    return this.coordinator.reconcileCompletedRun(...args);
  }

  override fetch(request: Request): Response {
    // Only the Worker's /ws/* routes call this, after checking the upgrade and authenticating.
    const role = request.headers.get("X-Socket-Role");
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
