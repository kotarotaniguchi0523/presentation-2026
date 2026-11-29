// @vitest-environment happy-dom
import { createRoot, flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { PreviewHostMessage, RunEvent, SessionState } from "../src/protocol";
import type { PreviewBridgeHandle } from "../src/ui/SlidePreviewFrame";
import { createConversationSocket } from "../src/ui/useConversationSocket";

class FakeSocket {
  static instances: FakeSocket[] = [];
  static readonly OPEN = 1;
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }
  /** Deliver a server message and let Solid apply the resulting signal writes. */
  receive(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
    flush();
  }
  drop() {
    this.readyState = 3;
    this.onclose?.();
  }
}

const STATE: SessionState = {
  conversationId: "1:1",
  repositoryId: "1",
  issueNumber: 1,
  issueUrl: null,
  title: "Deck",
  targetRepos: [],
  activeRun: { repositoryId: "1", runId: 10, attempt: 1 },
  lastCheckpointRun: null,
  status: "running",
  runnerConnection: "online",
  revision: 1,
  lastSeq: 2,
  persistence: {
    sessionSaved: "unknown",
    artifactSaved: "unknown",
    artifactUrl: null,
    artifactId: null,
    artifactChecksum: null,
    sourceArtifactUrl: null,
  },
  updatedAt: "2026-11-29T00:00:00Z",
};

const delta = (seq: number, text: string): RunEvent => ({
  version: 1,
  runId: 10,
  attempt: 1,
  seq,
  revision: 1,
  event: { type: "jsx.delta", text },
});

function snapshot(fields: {
  fullReload: boolean;
  jsxSnapshot: string;
  snapshotSeq: number;
  events: RunEvent[];
}) {
  return {
    type: "snapshot",
    state: STATE,
    chatMessages: [],
    jsxFinalized: false,
    ...fields,
  };
}

describe("Conversation WebSocket store", () => {
  afterEach(() => {
    FakeSocket.instances = [];
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function connect() {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeSocket);
    const previews: PreviewHostMessage[] = [];
    const bridge: PreviewBridgeHandle = { post: (m) => previews.push(m), navigate() {} };
    let dispose!: () => void;
    const live = createRoot((d) => {
      dispose = d;
      return createConversationSocket(() => 1);
    });
    flush();
    const socket = FakeSocket.instances.at(-1)!;
    socket.open();
    return { live, socket, previews, bridge, dispose };
  }

  it("keeps the JSX it has when a reconnect resumes from afterSeq, and replays it to a new preview", () => {
    const { live, socket, previews, bridge, dispose } = connect();
    expect(socket.url).toMatch(/\/ws\/browser\/1\?afterSeq=0$/);
    socket.receive(
      snapshot({
        fullReload: true,
        jsxSnapshot: "<Deck>",
        snapshotSeq: 1,
        events: [delta(2, "<Slide>")],
      }),
    );
    expect(live.jsxSnapshot()).toBe("<Deck><Slide>");

    socket.drop();
    vi.advanceTimersByTime(1000);
    flush();
    const resumed = FakeSocket.instances.at(-1)!;
    expect(resumed).not.toBe(socket);
    expect(resumed.url).toMatch(/afterSeq=2$/);
    resumed.open();
    // The DO resumes with only the new events and an empty jsxSnapshot (fullReload=false);
    // its snapshotSeq can sit behind what we already applied.
    resumed.receive(
      snapshot({
        fullReload: false,
        jsxSnapshot: "",
        snapshotSeq: 1,
        events: [delta(2, "<Slide>"), delta(3, "<Heading>")],
      }),
    );
    expect(live.jsxSnapshot()).toBe("<Deck><Slide><Heading>");

    live.setPreviewBridge(bridge);
    expect(previews.at(-1)).toMatchObject({ type: "jsx.snapshot", text: "<Deck><Slide><Heading>" });
    dispose();
  });

  it("replaces everything on a full reload", () => {
    const { live, socket, dispose } = connect();
    socket.receive(
      snapshot({ fullReload: true, jsxSnapshot: "<Old>", snapshotSeq: 5, events: [] }),
    );
    socket.receive(
      snapshot({ fullReload: true, jsxSnapshot: "<New>", snapshotSeq: 1, events: [] }),
    );
    expect(live.jsxSnapshot()).toBe("<New>");
    // and a later event after the reload's snapshotSeq is applied
    socket.receive({ type: "event", event: delta(2, "<More>") });
    expect(live.jsxSnapshot()).toBe("<New><More>");
    dispose();
  });
});
