import "./deck-styles";
import * as v from "valibot";
import {
  PREVIEW_CHANNEL,
  PreviewHostMessageSchema,
  type PreviewFrameMessage,
  type SlideLayoutIssue,
} from "../protocol";
import { mountStreamingDeck, type LiveDeckState } from "./live-deck";
import { createDeckMeasurer } from "./measure-slide";

const root = document.getElementById("root");
if (!root) {
  throw new Error("Missing #root mount container for suraido.js preview");
}

let hostPort: MessagePort | null = null;

function postToHost(message: PreviewFrameMessage): void {
  if (hostPort) {
    hostPort.postMessage(message);
    return;
  }
  if (window.parent && window.parent !== window) {
    window.parent.postMessage(message, "*");
  }
}

let currentRevision = 0;
let layoutIssues: SlideLayoutIssue[] = [];

function emitDeckState(state: LiveDeckState) {
  postToHost({
    channel: PREVIEW_CHANNEL,
    type: "deck.state",
    revision: state.revision,
    index: state.index,
    step: state.step,
    steps: state.steps,
    total: state.total,
    finalized: state.finalized,
    errorCount: state.errorCount,
    errors: state.errors,
    layoutIssues,
  });
}

const measurer = createDeckMeasurer((issues) => {
  layoutIssues = issues;
  emitDeckState(controller.getState());
});

const controller = mountStreamingDeck(root, {
  onStateChange(state: LiveDeckState) {
    emitDeckState(state);
    measurer.update(controller.getSlides());
  },
  onPostRefs(refs) {
    postToHost({ channel: PREVIEW_CHANNEL, type: "posts.wanted", urls: refs.map((r) => r.url) });
  },
  openPost(url) {
    postToHost({ channel: PREVIEW_CHANNEL, type: "post.open", url });
  },
});

function handleHostPayload(data: unknown): void {
  const parsed = v.safeParse(PreviewHostMessageSchema, data);
  if (!parsed.success) return;

  const msg = parsed.output;
  switch (msg.type) {
    case "reset":
      currentRevision = msg.revision;
      controller.reset(msg.revision);
      break;
    case "jsx.delta":
      if (msg.revision < currentRevision) return;
      if (msg.revision > currentRevision) {
        currentRevision = msg.revision;
        controller.reset(msg.revision);
      }
      controller.write(msg.text);
      break;
    case "jsx.snapshot":
      currentRevision = msg.revision;
      controller.loadSnapshot(msg.revision, msg.text, msg.finalized);
      break;
    case "end":
      if (msg.revision === currentRevision) {
        controller.end();
      }
      break;
    case "navigate":
      if (msg.action === "prev") controller.move(-1);
      else if (msg.action === "next") controller.move(1);
      else if (msg.action === "overview") controller.toggleOverview();
      else if (msg.action === "goto" && msg.index !== undefined) controller.goTo(msg.index);
      break;
    case "posts":
      controller.setPosts(msg.posts);
      measurer.setPosts(msg.posts);
      break;
  }
}

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== window.parent) return;

  // Bind dedicated MessageChannel port handed over by the host frame
  if (
    event.data &&
    typeof event.data === "object" &&
    (event.data as { channel?: unknown; type?: unknown }).channel === PREVIEW_CHANNEL &&
    (event.data as { type?: unknown }).type === "port.init" &&
    event.ports[0]
  ) {
    hostPort = event.ports[0];
    hostPort.onmessage = (portEvent: MessageEvent) => {
      handleHostPayload(portEvent.data);
    };
    postToHost({ channel: PREVIEW_CHANNEL, type: "ready" });
    return;
  }

  handleHostPayload(event.data);
});

postToHost({ channel: PREVIEW_CHANNEL, type: "ready" });
