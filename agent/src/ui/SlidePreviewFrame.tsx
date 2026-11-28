import { useEffect, useImperativeHandle, useRef } from "react";
import * as v from "valibot";
import { PREVIEW_CHANNEL, PreviewFrameMessageSchema, type PreviewHostMessage } from "../protocol";

export interface PreviewDeckMetrics {
  revision: number;
  index: number;
  step: number;
  steps: number;
  total: number;
  finalized: boolean;
  errorCount: number;
  errors: string[];
}

export interface SlidePreviewFrameHandle {
  post(message: PreviewHostMessage): void;
}

interface SlidePreviewFrameProps {
  ref?: React.Ref<SlidePreviewFrameHandle>;
  onDeckState: (state: PreviewDeckMetrics) => void;
}

/**
 * Isolated opaque-origin iframe host (`sandbox="allow-scripts"`) for the single suraido.js Deck (Spec §7.3).
 * Establishes a dedicated private `MessageChannel` port to the iframe on load so the preview
 * cannot access parent DOM, cookies, or same-origin storage while communicating safely.
 */
export function SlidePreviewFrame({ ref, onDeckState }: SlidePreviewFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const portRef = useRef<MessagePort | null>(null);
  const readyRef = useRef(false);
  const pendingRef = useRef<PreviewHostMessage[]>([]);
  const onDeckStateRef = useRef(onDeckState);

  useEffect(() => {
    onDeckStateRef.current = onDeckState;
  }, [onDeckState]);

  const sendNow = (msg: PreviewHostMessage) => {
    const port = portRef.current;
    if (!port || !readyRef.current) {
      pendingRef.current.push(msg);
      if (pendingRef.current.length > 200) {
        pendingRef.current = pendingRef.current.slice(-200);
      }
      return;
    }
    port.postMessage(msg);
  };

  useImperativeHandle(ref, () => ({
    post: sendNow,
  }));

  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;

    const handleFramePayload = (data: unknown) => {
      const parsed = v.safeParse(PreviewFrameMessageSchema, data);
      if (!parsed.success) return;
      const msg = parsed.output;
      if (msg.type === "ready") {
        readyRef.current = true;
        const port = portRef.current;
        if (port) {
          for (const queued of pendingRef.current.splice(0)) {
            port.postMessage(queued);
          }
        }
        return;
      }
      if (msg.type === "deck.state") {
        onDeckStateRef.current({
          revision: msg.revision,
          index: msg.index,
          step: msg.step,
          steps: msg.steps,
          total: msg.total,
          finalized: msg.finalized,
          errorCount: msg.errorCount,
          errors: msg.errors,
        });
      }
    };

    const establishPort = () => {
      if (portRef.current) return;
      const win = iframe.contentWindow;
      if (!win) return;
      readyRef.current = false;
      const channel = new MessageChannel();
      portRef.current = channel.port1;
      channel.port1.onmessage = (ev: MessageEvent) => handleFramePayload(ev.data);
      win.postMessage({ channel: PREVIEW_CHANNEL, type: "port.init" }, "*", [channel.port2]);
    };

    const onIframeLoad = () => {
      // Fresh document loaded in iframe — replace any previous port cleanly
      portRef.current?.close();
      portRef.current = null;
      establishPort();
    };

    const onWindowMessage = (event: MessageEvent) => {
      if (event.source !== iframe.contentWindow) return;
      establishPort();
    };

    iframe.addEventListener("load", onIframeLoad);
    window.addEventListener("message", onWindowMessage);

    return () => {
      iframe.removeEventListener("load", onIframeLoad);
      window.removeEventListener("message", onWindowMessage);
      portRef.current?.close();
      portRef.current = null;
      readyRef.current = false;
    };
  }, []);

  return (
    <div className="preview-iframe-shell">
      <iframe
        ref={iframeRef}
        src="/preview.html"
        title="suraido.js Live Slide Preview"
        className="preview-iframe"
        sandbox="allow-scripts"
      />
    </div>
  );
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export function makePreviewMessage(
  payload: DistributiveOmit<PreviewHostMessage, "channel">,
): PreviewHostMessage {
  return { channel: PREVIEW_CHANNEL, ...payload };
}
