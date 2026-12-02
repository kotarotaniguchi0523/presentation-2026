import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import * as v from "valibot";
import WebSocket from "ws";
import {
  DoToRunnerMessageSchema,
  type DoToRunnerMessage,
  type RunEventPayload,
  type RunnerToDoMessage,
} from "../src/protocol";
import type { BridgeToRelayMessage, RelayToBridgeMessage } from "./claude-bridge";
import { redactSensitiveText } from "./redact";
import {
  captureSessionCheckpoint,
  saveSessionCheckpoint,
  type CheckpointEndpoint,
  type SaveOutcome,
} from "./session-checkpoint";

export interface RelayOptions {
  workerWsUrl: string;
  ipcSocketPath: string;
  runId: number;
  attempt: number;
  getOidcToken: () => Promise<string>;
  extraSecretsToRedact?: readonly string[];
  maxUnackedEvents?: number;
  reconnectDelayMs?: number;
  drainTimeoutMs?: number;
  /** Optional factory for tests */
  createWebSocket?: (url: string, token: string) => WebSocket;
  /**
   * Where Claude Code keeps its session and where its checkpoint goes. Without it nothing is
   * saved and every run reports `sessionSaved: false`.
   */
  session?: {
    dir: string;
    endpoint: CheckpointEndpoint;
    /** Exact values a saved session must not contain (see `hostSecrets`). */
    secrets: readonly string[];
  };
  /** How long `close()` waits for a checkpoint save still in progress (default 120 s). */
  saveTimeoutMs?: number;
}

export interface RelayHandle {
  close(): Promise<void>;
  getStats(): {
    sentEvents: number;
    ackedEvents: number;
    pendingUnacked: number;
    reconnects: number;
  };
}

export async function fetchGitHubActionsOidcToken(audience: string): Promise<string> {
  const reqUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const reqToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!reqUrl || !reqToken) {
    throw new Error("Missing GitHub Actions OIDC environment variables (id-token: write required)");
  }
  const url = new URL(reqUrl);
  url.searchParams.set("audience", audience);
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${reqToken}`,
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    throw new Error(`Failed to request GitHub Actions OIDC token (${res.status})`);
  }
  const data = (await res.json()) as { value?: string };
  if (!data.value) {
    throw new Error("GitHub Actions OIDC response missing token value");
  }
  return data.value;
}

/**
 * Trusted host-side Relay (runs outside AWF, e.g. in `pre-agent-steps`).
 *
 * Security boundary (Spec §6.3 & §11.3):
 * - Holds OIDC token minting capability and Worker WebSocket endpoint.
 * - Never exposes OIDC credentials inside the AWF sandbox.
 * - Redacts secrets before forwarding any text/JSX delta or diagnostic detail to the Worker/DO.
 * - Maintains a bounded unacknowledged outbound queue and drains cleanly on shutdown.
 */
export async function startHostRelay(options: RelayOptions): Promise<RelayHandle> {
  const maxUnacked = options.maxUnackedEvents ?? 200;
  const reconnectDelayMs = options.reconnectDelayMs ?? 1000;
  const drainTimeoutMs = options.drainTimeoutMs ?? 3000;
  const extraSecrets = options.extraSecretsToRedact ?? [];

  fs.mkdirSync(path.dirname(options.ipcSocketPath), { recursive: true, mode: 0o755 });
  if (fs.existsSync(options.ipcSocketPath)) {
    fs.unlinkSync(options.ipcSocketPath);
  }

  let bridgeSocket: net.Socket | null = null;
  let ws: WebSocket | null = null;
  let closed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let sentEvents = 0;
  let ackedEvents = 0;
  let reconnects = 0;
  let lastHello: { sessionId?: string; resumed: boolean } | null = null;
  /** The checkpoint save and `runner.complete` that follow Claude's exit, while in progress. */
  let finishing: Promise<void> | null = null;
  /**
   * Whether Claude took any instruction this run. Until it does its session is the one restored
   * (or none): saving that would claim it has seen the deck the run was handed.
   */
  let instructionReachedClaude = false;

  const unackedQueue: Array<Extract<RunnerToDoMessage, { type: "runner.event" }>> = [];
  const pendingNonEventMessages: RunnerToDoMessage[] = [];
  const drainWaiters = new Set<() => void>();

  const notifyDrainIfEmpty = (): void => {
    if (unackedQueue.length === 0 && pendingNonEventMessages.length === 0) {
      for (const resolve of [...drainWaiters]) resolve();
      drainWaiters.clear();
    }
  };

  const waitForDrain = (timeoutMs: number): Promise<void> => {
    if (unackedQueue.length === 0 && pendingNonEventMessages.length === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        drainWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      drainWaiters.add(done);
    });
  };

  const sendToBridge = (msg: RelayToBridgeMessage): void => {
    if (bridgeSocket && !bridgeSocket.destroyed && bridgeSocket.writable) {
      bridgeSocket.write(`${JSON.stringify(msg)}\n`);
    }
  };

  // The relay connects long before the agent step starts the bridge, and the DO forwards input
  // as soon as a runner socket exists: input (the run's instruction included) waits here, in
  // order, until the bridge connects, instead of being dropped.
  const inputsAwaitingBridge: RelayToBridgeMessage[] = [];
  const sendInputToBridge = (msg: RelayToBridgeMessage): void => {
    if (bridgeSocket) sendToBridge(msg);
    else inputsAwaitingBridge.push(msg);
  };

  const sendWsRaw = (msg: RunnerToDoMessage): boolean => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  };

  const enqueueEvent = (revision: number, payload: RunEventPayload): void => {
    const sanitizedPayload: RunEventPayload =
      payload.type === "text.delta" || payload.type === "jsx.delta"
        ? { ...payload, text: redactSensitiveText(payload.text, extraSecrets) }
        : payload.type === "error"
          ? { ...payload, message: redactSensitiveText(payload.message, extraSecrets) }
          : payload;

    const frame: Extract<RunnerToDoMessage, { type: "runner.event" }> = {
      type: "runner.event",
      eventId: `${options.runId}-${options.attempt}-${randomUUID()}`,
      runId: options.runId,
      attempt: options.attempt,
      revision,
      payload: sanitizedPayload,
    };

    if (unackedQueue.length >= maxUnacked) {
      // Never hide dropped events silently (Spec §16): surface explicit buffer overflow error
      unackedQueue.shift();
      const overflowFrame: Extract<RunnerToDoMessage, { type: "runner.event" }> = {
        type: "runner.event",
        eventId: `${options.runId}-${options.attempt}-overflow-${randomUUID()}`,
        runId: options.runId,
        attempt: options.attempt,
        revision,
        payload: {
          type: "error",
          code: "relay_buffer_overflow",
          message: "Runner outbound buffer reached limit; oldest unacknowledged chunk dropped",
        },
      };
      unackedQueue.push(overflowFrame);
      sendWsRaw(overflowFrame);
    }

    unackedQueue.push(frame);
    sentEvents += 1;
    sendWsRaw(frame);
  };

  const sendReliableControl = (msg: RunnerToDoMessage): void => {
    if (!sendWsRaw(msg)) {
      pendingNonEventMessages.push(msg);
    }
  };

  const flushOnWsOpen = (): void => {
    if (lastHello) {
      sendWsRaw({
        type: "runner.hello",
        runId: options.runId,
        attempt: options.attempt,
        sessionId: lastHello.sessionId,
        resumed: lastHello.resumed,
      });
    }
    while (pendingNonEventMessages.length > 0) {
      const next = pendingNonEventMessages[0]!;
      if (!sendWsRaw(next)) return;
      pendingNonEventMessages.shift();
    }
    for (const frame of unackedQueue) {
      if (!sendWsRaw(frame)) return;
    }
    notifyDrainIfEmpty();
  };

  const connectWs = async (): Promise<void> => {
    if (closed) return;
    let token: string;
    try {
      token = await options.getOidcToken();
    } catch {
      scheduleReconnect();
      return;
    }
    if (closed) return;

    const socket = options.createWebSocket
      ? options.createWebSocket(options.workerWsUrl, token)
      : new WebSocket(options.workerWsUrl, {
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });

    ws = socket;

    socket.on("open", () => {
      flushOnWsOpen();
    });

    socket.on("message", (raw) => {
      let json: unknown;
      try {
        const text = new TextDecoder().decode(Array.isArray(raw) ? Buffer.concat(raw) : raw);
        json = JSON.parse(text);
      } catch {
        return;
      }
      const parsed = v.safeParse(DoToRunnerMessageSchema, json);
      if (!parsed.success) return;
      handleDoMessage(parsed.output);
    });

    socket.on("close", () => {
      if (ws === socket) ws = null;
      if (!closed) {
        reconnects += 1;
        scheduleReconnect();
      }
    });

    socket.on("error", () => {
      // handled by close
    });
  };

  const scheduleReconnect = (): void => {
    if (closed || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectWs();
    }, reconnectDelayMs);
  };

  const handleDoMessage = (msg: DoToRunnerMessage): void => {
    switch (msg.type) {
      case "do.ack": {
        const idx = unackedQueue.findIndex((item) => item.eventId === msg.eventId);
        if (idx >= 0) {
          unackedQueue.splice(idx, 1);
          ackedEvents += 1;
          notifyDrainIfEmpty();
        }
        break;
      }
      case "do.input": {
        sendInputToBridge({
          type: "input",
          messageId: msg.messageId,
          text: msg.text,
          viewContext: msg.viewContext,
        });
        break;
      }
      case "do.interrupt": {
        sendToBridge({
          type: "interrupt",
          commandId: msg.commandId,
        });
        break;
      }
      case "do.close": {
        // Ending Claude's stdin lets it finish the current reply and exit, saving the checkpoint.
        sendToBridge({ type: "shutdown" });
        break;
      }
      case "do.reauth_required": {
        if (ws) {
          ws.close(1000, "reauthenticating");
        }
        break;
      }
    }
  };

  const handleBridgeMessage = (msg: BridgeToRelayMessage): void => {
    switch (msg.type) {
      case "hello":
        lastHello = { sessionId: msg.sessionId, resumed: msg.resumed };
        // Sent directly if WS is open; otherwise flushOnWsOpen sends `lastHello` once (no duplicate!)
        sendWsRaw({
          type: "runner.hello",
          runId: options.runId,
          attempt: options.attempt,
          sessionId: msg.sessionId,
          resumed: msg.resumed,
        });
        break;
      case "text.delta":
        enqueueEvent(msg.revision, { type: "text.delta", text: msg.text });
        break;
      case "jsx.reset":
        enqueueEvent(msg.revision, { type: "jsx.reset", reason: msg.reason });
        break;
      case "jsx.delta":
        enqueueEvent(msg.revision, { type: "jsx.delta", text: msg.text });
        break;
      case "input.ack":
        if (msg.stage === "model_accepted") instructionReachedClaude = true;
        sendReliableControl({
          type: "runner.input_ack",
          messageId: msg.messageId,
          stage: msg.stage,
        });
        break;
      case "interrupt.ack":
        sendReliableControl({
          type: "runner.interrupt_ack",
          commandId: msg.commandId,
          stopped: msg.stopped,
          resumable: msg.resumable,
          detail: msg.detail ? redactSensitiveText(msg.detail, extraSecrets) : undefined,
        });
        break;
      case "error":
        enqueueEvent(0, { type: "error", message: msg.message, code: msg.code });
        break;
      case "complete": {
        // Read the session now, before anything awaits: once the bridge is acked the agent step
        // ends and gh-aw's secret redaction rewrites the files under /tmp/gh-aw in place.
        const captured =
          options.session && instructionReachedClaude
            ? captureSessionCheckpoint(options.session.dir, options.session.secrets)
            : ({ kind: "none" } as const);
        finishing = (async () => {
          const outcome: SaveOutcome = options.session
            ? await saveSessionCheckpoint(captured, options.session.endpoint)
            : { saved: false };
          if (!outcome.saved && outcome.code) {
            enqueueEvent(0, { type: "error", code: outcome.code, message: outcome.message ?? "" });
          }
          // Wait briefly for in-flight deltas to be ACKed before sending runner.complete
          await waitForDrain(Math.min(drainTimeoutMs, 1500));
          // Only now: once the DO hears this the run is finalizing and takes no more uploads.
          sendReliableControl({
            type: "runner.complete",
            runId: options.runId,
            attempt: options.attempt,
            exitCode: msg.exitCode,
            sessionId: msg.sessionId,
            sessionSaved: outcome.saved,
            finalJsx: redactSensitiveText(msg.finalJsx, extraSecrets),
          });
          sendToBridge({ type: "complete.ack" });
        })();
        break;
      }
    }
  };

  const server = net.createServer((socket) => {
    bridgeSocket = socket;
    for (const msg of inputsAwaitingBridge.splice(0)) sendToBridge(msg);
    const rl = createInterface({ input: socket, crlfDelay: Infinity });
    // readline re-emits the socket's errors: writing to a bridge that has just exited fails with
    // EPIPE, which must not crash the relay (the socket's close clears it).
    rl.on("error", () => {});
    rl.on("line", (line) => {
      if (!line.trim()) return;
      try {
        const msg = JSON.parse(line) as BridgeToRelayMessage;
        handleBridgeMessage(msg);
      } catch {
        // ignore malformed IPC line
      }
    });
    socket.on("close", () => {
      if (bridgeSocket === socket) bridgeSocket = null;
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.ipcSocketPath, () => {
      try {
        fs.chmodSync(options.ipcSocketPath, 0o660);
      } catch {
        // ignore on filesystems that don't support chmod on sockets
      }
      resolve();
    });
  });

  await connectWs();

  return {
    async close(): Promise<void> {
      sendToBridge({ type: "shutdown" });
      if (finishing) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          finishing,
          new Promise((resolve) => (timer = setTimeout(resolve, options.saveTimeoutMs ?? 120_000))),
        ]);
        clearTimeout(timer);
      }
      await waitForDrain(drainTimeoutMs);
      closed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (ws) {
        try {
          ws.close(1000, "relay_shutdown");
        } catch {
          // ignore
        }
        ws = null;
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      if (fs.existsSync(options.ipcSocketPath)) {
        try {
          fs.unlinkSync(options.ipcSocketPath);
        } catch {
          // ignore
        }
      }
    },
    getStats() {
      return {
        sentEvents,
        ackedEvents,
        pendingUnacked: unackedQueue.length,
        reconnects,
      };
    },
  };
}
