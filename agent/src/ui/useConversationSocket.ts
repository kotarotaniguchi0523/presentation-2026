import { useCallback, useEffect, useRef, useState } from "react";
import * as v from "valibot";
import {
  DoToBrowserMessageSchema,
  type ChatRecord,
  type ClientCommand,
  type RunEvent,
  type SessionState,
  type ViewContext,
} from "../protocol";

export interface ConversationLiveView {
  wsStatus: "disconnected" | "connecting" | "connected";
  state: SessionState | null;
  chatMessages: ChatRecord[];
  jsxSource: string;
  jsxFinalized: boolean;
  lastError: string | null;
  lastInterruptDetail: string | null;
  sendFollowUp(text: string, viewContext?: ViewContext): string;
  sendInterrupt(): string;
}

export interface JsxStreamCallbacks {
  onSnapshot(revision: number, text: string, finalized: boolean): void;
  onReset(revision: number): void;
  onDelta(revision: number, text: string): void;
  onEnd(revision: number): void;
}

interface LiveStoreSnapshot {
  issueNumber: number;
  wsStatus: "disconnected" | "connecting" | "connected";
  state: SessionState | null;
  chatMessages: ChatRecord[];
  jsxSource: string;
  jsxFinalized: boolean;
  lastError: string | null;
  lastInterruptDetail: string | null;
}

function createEmptyStore(issueNumber: number): LiveStoreSnapshot {
  return {
    issueNumber,
    wsStatus: "connecting",
    state: null,
    chatMessages: [],
    jsxSource: "",
    jsxFinalized: false,
    lastError: null,
    lastInterruptDetail: null,
  };
}

function applyRunEventToChat(prev: ChatRecord[], event: RunEvent): ChatRecord[] {
  const payload = event.event;
  if (payload.type === "text.delta") {
    const id = `assistant-${event.runId}-${event.attempt}`;
    const idx = prev.findIndex((m) => m.id === id);
    if (idx >= 0) {
      const next = prev.slice();
      const target = next[idx]!;
      next[idx] = { ...target, text: target.text + payload.text };
      return next;
    }
    return [
      ...prev,
      {
        id,
        role: "assistant",
        text: payload.text,
        createdAt: new Date().toISOString(),
      },
    ];
  }
  if (payload.type === "input.ack") {
    const idx = prev.findIndex((m) => m.id === payload.messageId);
    if (idx < 0) return prev;
    const next = prev.slice();
    next[idx] = { ...next[idx]!, ackStage: payload.stage };
    return next;
  }
  return prev;
}

/**
 * Manages the authenticated browser WebSocket to `/ws/browser/:issueNumber`
 * with `afterSeq` resume, automatic backoff reconnect, and direct forwarding of
 * JSX deltas into the isolated suraido.js preview iframe.
 */
export function useConversationSocket(
  issueNumber: number | null,
  jsxCallbacks: JsxStreamCallbacks,
): ConversationLiveView {
  const [store, setStore] = useState<LiveStoreSnapshot | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const lastSeqRef = useRef(0);
  const callbacksRef = useRef(jsxCallbacks);

  useEffect(() => {
    callbacksRef.current = jsxCallbacks;
  }, [jsxCallbacks]);

  useEffect(() => {
    if (issueNumber === null) {
      lastSeqRef.current = 0;
      return;
    }

    let disposed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempt = 0;

    const updateStore = (updater: (prev: LiveStoreSnapshot) => LiveStoreSnapshot) => {
      setStore((prev) => {
        const base =
          prev && prev.issueNumber === issueNumber ? prev : createEmptyStore(issueNumber);
        return updater(base);
      });
    };

    const connect = () => {
      if (disposed) return;
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const url = `${protocol}//${window.location.host}/ws/browser/${issueNumber}?afterSeq=${lastSeqRef.current}`;
      const ws = new WebSocket(url);
      wsRef.current = ws;

      ws.addEventListener("open", () => {
        if (disposed) return;
        reconnectAttempt = 0;
        updateStore((prev) => ({ ...prev, wsStatus: "connected", lastError: null }));
      });

      ws.addEventListener("message", (ev) => {
        if (disposed) return;
        let json: unknown;
        try {
          json = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        const parsed = v.safeParse(DoToBrowserMessageSchema, json);
        if (!parsed.success) return;
        const msg = parsed.output;

        if (msg.type === "snapshot") {
          let replayedInterrupt: string | null = null;
          let replayedError: string | null = null;
          const observeControlEvent = (event: RunEvent) => {
            if (event.event.type === "interrupt.result") {
              replayedInterrupt =
                event.event.detail ?? (event.event.stopped ? "Interrupted" : "Interrupt failed");
            } else if (event.event.type === "error") {
              replayedError = event.event.message;
            }
          };

          if (msg.fullReload) {
            let rebuilt = msg.jsxSnapshot;
            callbacksRef.current.onSnapshot(msg.state.revision, msg.jsxSnapshot, msg.jsxFinalized);
            for (const event of msg.events) {
              lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
              observeControlEvent(event);
              if (event.event.type === "jsx.reset") {
                rebuilt = "";
                callbacksRef.current.onReset(event.revision);
              } else if (event.event.type === "jsx.delta") {
                rebuilt += event.event.text;
                callbacksRef.current.onDelta(event.revision, event.event.text);
              }
            }
            lastSeqRef.current = Math.max(lastSeqRef.current, msg.state.lastSeq);
            if (msg.jsxFinalized) {
              callbacksRef.current.onEnd(msg.state.revision);
            }
            updateStore((prev) => ({
              ...prev,
              state: msg.state,
              chatMessages: msg.chatMessages,
              jsxSource: rebuilt,
              jsxFinalized: msg.jsxFinalized,
              lastInterruptDetail: replayedInterrupt ?? prev.lastInterruptDetail,
              lastError: replayedError ?? prev.lastError,
            }));
          } else {
            // Incremental afterSeq reconnect: apply ONLY missed events without wiping rendered JSX
            let deltaReset = false;
            let deltaText = "";
            for (const event of msg.events) {
              if (event.seq <= lastSeqRef.current) continue;
              lastSeqRef.current = event.seq;
              observeControlEvent(event);
              if (event.event.type === "jsx.reset") {
                deltaReset = true;
                deltaText = "";
                callbacksRef.current.onReset(event.revision);
              } else if (event.event.type === "jsx.delta") {
                deltaText += event.event.text;
                callbacksRef.current.onDelta(event.revision, event.event.text);
              }
            }
            lastSeqRef.current = Math.max(lastSeqRef.current, msg.state.lastSeq);
            if (msg.jsxFinalized) {
              callbacksRef.current.onEnd(msg.state.revision);
            }
            updateStore((prev) => ({
              ...prev,
              state: msg.state,
              chatMessages: msg.chatMessages,
              jsxSource: deltaReset ? deltaText : prev.jsxSource + deltaText,
              jsxFinalized: msg.jsxFinalized,
              lastInterruptDetail: replayedInterrupt ?? prev.lastInterruptDetail,
              lastError: replayedError ?? prev.lastError,
            }));
          }
          return;
        }

        if (msg.type === "chat.append") {
          updateStore((prev) => {
            if (prev.chatMessages.some((m) => m.id === msg.message.id)) return prev;
            return { ...prev, chatMessages: [...prev.chatMessages, msg.message] };
          });
          return;
        }

        if (msg.type === "state") {
          const isEnded =
            msg.state.status === "finalizing" ||
            msg.state.status === "idle" ||
            msg.state.status === "failed" ||
            msg.state.status === "cancelled";
          if (isEnded) {
            callbacksRef.current.onEnd(msg.state.revision);
          }
          updateStore((prev) => ({
            ...prev,
            state: msg.state,
            jsxFinalized: isEnded ? true : prev.jsxFinalized,
          }));
          return;
        }

        if (msg.type === "error") {
          updateStore((prev) => ({ ...prev, lastError: msg.message }));
          return;
        }

        if (msg.type === "event") {
          const event = msg.event;
          if (event.seq <= lastSeqRef.current) return;
          lastSeqRef.current = event.seq;

          if (event.event.type === "jsx.reset") {
            callbacksRef.current.onReset(event.revision);
          } else if (event.event.type === "jsx.delta") {
            callbacksRef.current.onDelta(event.revision, event.event.text);
          }

          updateStore((prev) => {
            const nextMessages = applyRunEventToChat(prev.chatMessages, event);
            if (event.event.type === "jsx.reset") {
              return { ...prev, chatMessages: nextMessages, jsxSource: "", jsxFinalized: false };
            }
            if (event.event.type === "jsx.delta") {
              return {
                ...prev,
                chatMessages: nextMessages,
                jsxSource: prev.jsxSource + event.event.text,
                jsxFinalized: false,
              };
            }
            if (event.event.type === "interrupt.result") {
              return {
                ...prev,
                chatMessages: nextMessages,
                lastInterruptDetail:
                  event.event.detail ?? (event.event.stopped ? "Interrupted" : "Interrupt failed"),
              };
            }
            if (event.event.type === "error") {
              return { ...prev, chatMessages: nextMessages, lastError: event.event.message };
            }
            if (event.event.type === "run.status" && prev.state) {
              return {
                ...prev,
                chatMessages: nextMessages,
                state: { ...prev.state, status: event.event.status },
              };
            }
            if (event.event.type === "persistence.update" && prev.state) {
              return {
                ...prev,
                chatMessages: nextMessages,
                state: {
                  ...prev.state,
                  persistence: { ...prev.state.persistence, ...event.event.persistence },
                  lastCheckpointRun: event.event.checkpointRun ?? prev.state.lastCheckpointRun,
                },
              };
            }
            return { ...prev, chatMessages: nextMessages };
          });
        }
      });

      ws.addEventListener("close", () => {
        if (disposed) return;
        updateStore((prev) => ({ ...prev, wsStatus: "disconnected" }));
        const delay = Math.min(1000 * 2 ** reconnectAttempt, 15000);
        reconnectAttempt += 1;
        reconnectTimer = setTimeout(connect, delay);
      });
    };

    lastSeqRef.current = 0;
    connect();

    return () => {
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [issueNumber]);

  const sendCommand = useCallback(
    (cmd: ClientCommand) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        if (issueNumber !== null) {
          setStore((prev) =>
            prev && prev.issueNumber === issueNumber
              ? { ...prev, lastError: "WebSocket is not connected" }
              : prev,
          );
        }
        return;
      }
      ws.send(JSON.stringify(cmd));
    },
    [issueNumber],
  );

  const sendFollowUp = useCallback(
    (text: string, viewContext?: ViewContext): string => {
      const messageId = crypto.randomUUID();
      if (issueNumber !== null) {
        setStore((prev) => {
          const base =
            prev && prev.issueNumber === issueNumber ? prev : createEmptyStore(issueNumber);
          return {
            ...base,
            chatMessages: [
              ...base.chatMessages,
              {
                id: messageId,
                role: "user",
                text,
                createdAt: new Date().toISOString(),
              },
            ],
          };
        });
      }
      sendCommand({ type: "input", messageId, text, viewContext });
      return messageId;
    },
    [issueNumber, sendCommand],
  );

  const sendInterrupt = useCallback((): string => {
    const commandId = crypto.randomUUID();
    sendCommand({ type: "interrupt", commandId });
    return commandId;
  }, [sendCommand]);

  // Derive active view purely from current issueNumber without synchronous setState in effects
  const active = issueNumber !== null && store?.issueNumber === issueNumber ? store : null;

  return {
    wsStatus: active?.wsStatus ?? (issueNumber === null ? "disconnected" : "connecting"),
    state: active?.state ?? null,
    chatMessages: active?.chatMessages ?? [],
    jsxSource: active?.jsxSource ?? "",
    jsxFinalized: active?.jsxFinalized ?? false,
    lastError: active?.lastError ?? null,
    lastInterruptDetail: active?.lastInterruptDetail ?? null,
    sendFollowUp,
    sendInterrupt,
  };
}
