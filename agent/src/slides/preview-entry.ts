import "suraido.js/deck.css";
import "suraido.js/themes/olivia.css";
import "./preview.css";
import * as v from "valibot";
import { PREVIEW_CHANNEL, PreviewHostMessageSchema, type PreviewFrameMessage } from "../protocol";
import { mountStreamingDeck, type LiveDeckState } from "./live-deck";
import { measureCurrentSlide } from "./measure-slide";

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
let measureRafId: number | null = null;

function emitDeckState(
  state: LiveDeckState,
  layoutIssues = measureCurrentSlide(root!, state.index),
) {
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

const controller = mountStreamingDeck(root, {
  onStateChange(state: LiveDeckState) {
    emitDeckState(state);
    if (measureRafId !== null) {
      cancelAnimationFrame(measureRafId);
    }
    measureRafId = requestAnimationFrame(() => {
      measureRafId = null;
      emitDeckState(state);
    });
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
