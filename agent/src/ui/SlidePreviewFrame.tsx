import { createEffect, createSignal, onCleanup } from "solid-js";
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

export function SlidePreviewFrame(props: SlidePreviewFrameProps) {
  let iframeEl: HTMLIFrameElement | undefined;
  let port: MessagePort | null = null;
  let ready = false;
  const pending: PreviewHostMessage[] = [];
  const [frameReady, setFrameReady] = createSignal(false);

  const flushPending = () => {
    if (!ready || !port) return;
    while (pending.length > 0) {
      const next = pending.shift();
      if (next) port.postMessage(next);
    }
  };

  const bridge: PreviewBridgeHandle = {
    post(msg) {
      if (ready && port) {
        port.postMessage(msg);
      } else {
        pending.push(msg);
      }
    },
    navigate(action, index) {
      bridge.post({ channel: PREVIEW_CHANNEL, type: "navigate", action, index });
    },
  };

  const establishChannel = () => {
    const win = iframeEl?.contentWindow;
    if (!win) return;

    if (port) {
      port.onmessage = null;
      port.close();
      port = null;
    }
    ready = false;
    setFrameReady(false);

    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = (event: MessageEvent) => {
      const parsed = v.safeParse(PreviewFrameMessageSchema, event.data);
      if (!parsed.success) return;
      if (parsed.output.type === "ready") {
        ready = true;
        setFrameReady(true);
        flushPending();
        props.onReady?.(bridge);
      } else {
        props.onDeckStateChange?.({
          revision: parsed.output.revision,
          index: parsed.output.index,
          step: parsed.output.step,
          steps: parsed.output.steps,
          total: parsed.output.total,
          finalized: parsed.output.finalized,
          errorCount: parsed.output.errorCount,
          errors: parsed.output.errors,
          layoutIssues: parsed.output.layoutIssues ?? [],
        });
      }
    };
    port.start();

    win.postMessage({ channel: PREVIEW_CHANNEL, type: "port.init" }, "*", [channel.port2]);
  };

  createEffect(
    () => iframeEl,
    () => {
      props.onReady?.(bridge);
      onCleanup(() => {
        if (port) {
          port.onmessage = null;
          port.close();
          port = null;
        }
      });
    },
  );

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
