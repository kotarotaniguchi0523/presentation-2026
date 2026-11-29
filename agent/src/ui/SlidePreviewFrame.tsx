import { createSignal, onCleanup } from "solid-js";
import * as v from "valibot";
import {
  PREVIEW_CHANNEL,
  PreviewFrameMessageSchema,
  type PreviewHostMessage,
  type SlideLayoutIssue,
} from "../protocol";

export interface DeckStateInfo {
  revision: number;
  index: number;
  step: number;
  steps: number;
  total: number;
  finalized: boolean;
  errorCount: number;
  errors: string[];
  layoutIssues: SlideLayoutIssue[];
}

export interface PreviewBridgeHandle {
  post(msg: PreviewHostMessage): void;
  navigate(action: "prev" | "next" | "goto" | "overview", index?: number): void;
}

interface SlidePreviewFrameProps {
  title?: string;
  onReady?: (bridge: PreviewBridgeHandle) => void;
  onDeckStateChange?: (state: DeckStateInfo) => void;
}

/**
 * Sandboxed suraido.js preview. `onReady` fires once per frame load, after the MessageChannel
 * is up, with a bridge whose messages go straight through; replay whatever the frame should show.
 */
export function SlidePreviewFrame(props: SlidePreviewFrameProps) {
  let iframeEl: HTMLIFrameElement | undefined;
  let port: MessagePort | null = null;
  const [frameReady, setFrameReady] = createSignal(false);

  const closePort = () => {
    if (!port) return;
    port.onmessage = null;
    port.close();
    port = null;
  };
  onCleanup(closePort);

  const bridge: PreviewBridgeHandle = {
    post(msg) {
      port?.postMessage(msg);
    },
    navigate(action, index) {
      bridge.post({ channel: PREVIEW_CHANNEL, type: "navigate", action, index });
    },
  };

  const establishChannel = () => {
    const win = iframeEl?.contentWindow;
    if (!win) return;
    closePort();
    setFrameReady(false);

    const channel = new MessageChannel();
    const ownPort = channel.port1;
    port = ownPort;
    ownPort.onmessage = (event: MessageEvent) => {
      const parsed = v.safeParse(PreviewFrameMessageSchema, event.data);
      if (!parsed.success) return;
      const msg = parsed.output;
      if (msg.type === "ready") {
        setFrameReady(true);
        props.onReady?.(bridge);
      } else {
        const { channel: _channel, type: _type, layoutIssues, ...rest } = msg;
        props.onDeckStateChange?.({ ...rest, layoutIssues: layoutIssues ?? [] });
      }
    };
    ownPort.start();
    win.postMessage({ channel: PREVIEW_CHANNEL, type: "port.init" }, "*", [channel.port2]);
  };

  return (
    <div class="preview-frame-wrap">
      <iframe
        ref={(el) => {
          iframeEl = el;
        }}
        title={props.title ?? "suraido.js Slide Preview"}
        src="/preview.html"
        sandbox="allow-scripts"
        class="preview-iframe"
        data-ready={frameReady() ? "true" : "false"}
        onLoad={establishChannel}
      />
    </div>
  );
}
