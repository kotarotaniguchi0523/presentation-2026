import { createSignal, onCleanup } from "solid-js";
import * as v from "valibot";
import {
  PREVIEW_CHANNEL,
  PreviewFrameMessageSchema,
  type PreviewHostMessage,
  type SlideLayoutIssue,
} from "../protocol";
import { parsePostUrl, type PostCard } from "../slides/post";
import { createPostCardFeed } from "./post-cards";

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
  /**
   * Reads the X posts the drawn deck names (the Worker's `posts.resolve`). Without it the
   * preview's posts show their link alone.
   */
  resolvePosts?: (urls: string[]) => Promise<{ posts: PostCard[]; retry: string[] }>;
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

  // The frame cannot reach the network (connect-src 'none'): it names its posts, this page reads
  // them through the Worker and hands the text back.
  const postFeed = createPostCardFeed(
    (urls) => props.resolvePosts?.(urls) ?? Promise.resolve({ posts: [], retry: [] }),
    (posts) => bridge.post({ channel: PREVIEW_CHANNEL, type: "posts", posts }),
  );
  onCleanup(() => postFeed.dispose());

  const establishChannel = () => {
    const win = iframeEl?.contentWindow;
    if (!win) return;
    closePort();
    setFrameReady(false);

    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = (event: MessageEvent) => {
      const parsed = v.safeParse(PreviewFrameMessageSchema, event.data);
      if (!parsed.success) return;
      const msg = parsed.output;
      if (msg.type === "ready") {
        setFrameReady(true);
        props.onReady?.(bridge);
        postFeed.replay();
      } else if (msg.type === "posts.wanted") {
        postFeed.update(msg.urls);
      } else if (msg.type === "post.open") {
        // The click's user activation reaches this (ancestor) page. Only a post on x.com opens,
        // rebuilt from its parts rather than taken as the frame wrote it.
        const ref = parsePostUrl(msg.url);
        if (ref) window.open(ref.url, "_blank", "noopener,noreferrer");
      } else {
        const { channel: _channel, type: _type, layoutIssues, ...rest } = msg;
        props.onDeckStateChange?.({ ...rest, layoutIssues: layoutIssues ?? [] });
      }
    };
    port.start();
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
