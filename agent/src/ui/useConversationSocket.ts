import { createEffect, createSignal, onCleanup, type Accessor } from "solid-js";
import * as v from "valibot";
import {
  DoToBrowserMessageSchema,
  PREVIEW_CHANNEL,
  type ChatRecord,
  type SessionState,
  type ViewContext,
} from "../protocol";
import type { PreviewBridgeHandle } from "./SlidePreviewFrame";

type SocketConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface ConversationLiveStore {
  state: Accessor<SessionState | null>;
  chatMessages: Accessor<ChatRecord[]>;
  socketState: Accessor<SocketConnectionState>;
  droppedGap: Accessor<{ fromSeq: number; toSeq: number } | null>;
  lastError: Accessor<string | null>;
  jsxSnapshot: Accessor<string>;
  sendInput(text: string, viewContext?: ViewContext): string | null;
  sendInterrupt(): void;
  setPreviewBridge(bridge: PreviewBridgeHandle | null): void;
  syncInitialData(data: {
    state: SessionState;
    chatMessages: ChatRecord[];
    jsx: string;
    jsxFinalized: boolean;
  }): void;
}

export function createConversationSocket(
  issueNumber: Accessor<number | null>,
): ConversationLiveStore {
  const [state, setState] = createSignal<SessionState | null>(null);
  const [chatMessages, setChatMessages] = createSignal<ChatRecord[]>([]);
  const [socketState, setSocketState] = createSignal<SocketConnectionState>("disconnected");
  const [droppedGap, setDroppedGap] = createSignal<{ fromSeq: number; toSeq: number } | null>(null);
  const [lastError, setLastError] = createSignal<string | null>(null);
  const [jsxSnapshot, setJsxSnapshot] = createSignal<string>("");

  let ws: WebSocket | null = null;
  let lastSeq = 0;
  let reconnectTimer: number | null = null;
  let reconnectAttempt = 0;
  let currentRevision = 0;
  let currentJsx = "";
  let currentFinalized = false;
  let previewBridge: PreviewBridgeHandle | null = null;

  const pushPreview = (msg: Parameters<PreviewBridgeHandle["post"]>[0]) => {
    previewBridge?.post(msg);
  };

  const replayPreviewSnapshot = () => {
    pushPreview({
      channel: PREVIEW_CHANNEL,
      type: "jsx.snapshot",
      revision: currentRevision,
      text: currentJsx,
      finalized: currentFinalized,
    });
  };

  const applyServerMessage = (raw: string) => {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return;
    }
    const parsed = v.safeParse(DoToBrowserMessageSchema, json);
    if (!parsed.success) return;
    const msg = parsed.output;

    if (msg.type === "snapshot") {
      setState(msg.state);
      setChatMessages(msg.chatMessages);
      setDroppedGap(msg.droppedGap ?? null);
      lastSeq = msg.snapshotSeq;
      currentRevision = msg.state.revision;
      currentJsx = msg.jsxSnapshot;
      currentFinalized = msg.jsxFinalized;
      setJsxSnapshot(currentJsx);

      if (msg.fullReload) {
        replayPreviewSnapshot();
      }

      for (const ev of msg.events) {
        if (ev.seq > lastSeq) {
          lastSeq = ev.seq;
          if (ev.event.type === "jsx.reset") {
            currentRevision = ev.revision;
            currentJsx = "";
            currentFinalized = false;
            setJsxSnapshot("");
            pushPreview({ channel: PREVIEW_CHANNEL, type: "reset", revision: ev.revision });
          } else if (ev.event.type === "jsx.delta") {
            currentRevision = ev.revision;
            currentJsx += ev.event.text;
            setJsxSnapshot(currentJsx);
            pushPreview({
              channel: PREVIEW_CHANNEL,
              type: "jsx.delta",
              revision: ev.revision,
              text: ev.event.text,
            });
          }
        }
      }
      return;
    }

    if (msg.type === "event") {
      const ev = msg.event;
      if (ev.seq <= lastSeq) return;
      lastSeq = ev.seq;
      const e = ev.event;
      if (e.type === "text.delta") {
        setChatMessages((prev) => {
          const next = [...prev];
          const last = next[next.length - 1];
          if (last && last.role === "assistant") {
            next[next.length - 1] = { ...last, text: last.text + e.text };
          } else {
            next.push({
              id: `assistant-${ev.seq}`,
              role: "assistant",
              text: e.text,
              createdAt: new Date().toISOString(),
            });
          }
          return next;
        });
      } else if (e.type === "jsx.reset") {
        currentRevision = ev.revision;
        currentJsx = "";
        currentFinalized = false;
        setJsxSnapshot("");
        pushPreview({ channel: PREVIEW_CHANNEL, type: "reset", revision: ev.revision });
      } else if (e.type === "jsx.delta") {
        currentRevision = ev.revision;
        currentJsx += e.text;
        setJsxSnapshot(currentJsx);
        pushPreview({
          channel: PREVIEW_CHANNEL,
          type: "jsx.delta",
          revision: ev.revision,
          text: e.text,
        });
      } else if (e.type === "run.status") {
        if (e.status === "idle" || e.status === "finalizing") {
          currentFinalized = true;
          pushPreview({ channel: PREVIEW_CHANNEL, type: "end", revision: ev.revision });
        }
      } else if (e.type === "input.ack") {
        setChatMessages((prev) =>
          prev.map((m) => (m.id === e.messageId ? { ...m, ackStage: e.stage } : m)),
        );
      } else if (e.type === "interrupt.result") {
        setChatMessages((prev) => [
          ...prev,
          {
            id: `sys-${ev.seq}`,
            role: "system",
            text: e.stopped
              ? `中断しました (${e.resumable ? "同一セッション再開可能" : "新規Runが必要"})${e.detail ? `: ${e.detail}` : ""}`
              : `中断失敗: ${e.detail ?? "unknown"}`,
            createdAt: new Date().toISOString(),
          },
        ]);
      } else if (e.type === "error") {
        setLastError(e.message);
      }
      return;
    }

    if (msg.type === "state") {
      setState(msg.state);
      return;
    }

    if (msg.type === "chat.append") {
      setChatMessages((prev) => {
        if (prev.some((m) => m.id === msg.message.id)) {
          return prev.map((m) => (m.id === msg.message.id ? msg.message : m));
        }
        return [...prev, msg.message];
      });
      return;
    }

    if (msg.type === "error") {
      setLastError(msg.message);
    }
  };

  createEffect(
    () => issueNumber(),
    (num) => {
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (ws) {
        ws.close();
        ws = null;
      }

      lastSeq = 0;
      reconnectAttempt = 0;
      currentRevision = 0;
      currentJsx = "";
      currentFinalized = false;
      setState(null);
      setChatMessages([]);
      setJsxSnapshot("");
      setDroppedGap(null);
      setLastError(null);
      replayPreviewSnapshot();

      if (!num) {
        setSocketState("disconnected");
        return;
      }

      let disposed = false;
      const connect = () => {
        if (disposed) return;
        setSocketState(reconnectAttempt > 0 ? "reconnecting" : "connecting");
        const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
        const url = `${protocol}//${window.location.host}/ws/browser/${num}?afterSeq=${lastSeq}`;
        const socket = new WebSocket(url);
        ws = socket;

        socket.onopen = () => {
          if (disposed) return;
          reconnectAttempt = 0;
          setSocketState("connected");
        };
        socket.onmessage = (ev) => {
          if (typeof ev.data === "string") {
            applyServerMessage(ev.data);
          }
        };
        socket.onerror = () => {
          setLastError("WebSocket 通信エラーが発生しました");
        };
        socket.onclose = () => {
          if (disposed) return;
          setSocketState("reconnecting");
          reconnectAttempt += 1;
          const delay = Math.min(1000 * 2 ** (reconnectAttempt - 1), 15_000);
          reconnectTimer = window.setTimeout(connect, delay);
        };
      };

      connect();
      onCleanup(() => {
        disposed = true;
        if (reconnectTimer !== null) {
          window.clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        if (ws) {
          ws.close();
          ws = null;
        }
      });
    },
  );

  return {
    state,
    chatMessages,
    socketState,
    droppedGap,
    lastError,
    jsxSnapshot,
    setPreviewBridge(bridge) {
      previewBridge = bridge;
      if (bridge) {
        replayPreviewSnapshot();
      }
    },
    syncInitialData(data) {
      const current = state();
      if (!current || current.issueNumber !== data.state.issueNumber) {
        setState(data.state);
        setChatMessages(data.chatMessages);
        currentRevision = data.state.revision;
        currentJsx = data.jsx;
        currentFinalized = data.jsxFinalized;
        setJsxSnapshot(data.jsx);
        replayPreviewSnapshot();
      }
    },
    sendInput(text, viewContext) {
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        setLastError("WebSocket が未接続のため直接入力できません");
        return null;
      }
      const messageId =
        typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `msg-${Date.now()}`;
      setChatMessages((prev) => [
        ...prev,
        { id: messageId, role: "user", text, createdAt: new Date().toISOString() },
      ]);
      ws.send(JSON.stringify({ type: "input", messageId, text, viewContext }));
      return messageId;
    },
    sendInterrupt() {
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        setLastError("WebSocket が未接続のため中断要求を送信できません");
        return;
      }
      const commandId =
        typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `int-${Date.now()}`;
      ws.send(JSON.stringify({ type: "interrupt", commandId }));
    },
  };
}
