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

  const event = (seq: number, payload: RunEvent["event"]) => ({
    type: "event",
    event: { version: 1, runId: 10, attempt: 1, seq, revision: 2, event: payload },
  });

  it("streams JSX resets and deltas into the preview and the local copy", () => {
    const { live, socket, previews, bridge, dispose } = connect();
    live.setPreviewBridge(bridge);
    socket.receive(
      snapshot({ fullReload: true, jsxSnapshot: "<Old>", snapshotSeq: 1, events: [] }),
    );
    socket.receive({
      type: "event",
      event: { ...delta(2, ""), event: { type: "run.status", status: "idle" } },
    });
    expect(previews.at(-1)).toEqual({ channel: "suraido-preview", type: "end", revision: 1 });
    socket.receive(event(3, { type: "jsx.reset", reason: "new revision" }));
    expect(live.jsxSnapshot()).toBe("");
    // The reset starts an unfinished revision: a preview that reloads now must not see it as final
    live.setPreviewBridge(bridge);
    expect(previews.at(-1)).toEqual({
      channel: "suraido-preview",
      type: "jsx.snapshot",
      revision: 2,
      text: "",
      finalized: false,
    });
    socket.receive(event(4, { type: "jsx.delta", text: "<Deck>" }));
    expect(live.jsxSnapshot()).toBe("<Deck>");
    expect(previews.slice(-3)).toEqual([
      { channel: "suraido-preview", type: "reset", revision: 2 },
      { channel: "suraido-preview", type: "jsx.snapshot", revision: 2, text: "", finalized: false },
      { channel: "suraido-preview", type: "jsx.delta", revision: 2, text: "<Deck>" },
    ]);

    // A reset inside a resume snapshot behaves the same way
    socket.receive(
      snapshot({
        fullReload: false,
        jsxSnapshot: "",
        snapshotSeq: 1,
        events: [
          { ...delta(5, ""), revision: 3, event: { type: "jsx.reset" } },
          { ...delta(6, "<New>"), revision: 3 },
        ],
      }),
    );
    expect(live.jsxSnapshot()).toBe("<New>");
    expect(previews.slice(-2)).toEqual([
      { channel: "suraido-preview", type: "reset", revision: 3 },
      { channel: "suraido-preview", type: "jsx.delta", revision: 3, text: "<New>" },
    ]);
    // An event at or below the last seq is a replay and is ignored
    socket.receive(event(6, { type: "jsx.delta", text: "<Dup>" }));
    expect(live.jsxSnapshot()).toBe("<New>");
    dispose();
  });

  it("builds the assistant reply from text deltas and applies acks, interrupts and errors", () => {
    const { live, socket, dispose } = connect();
    socket.receive({
      ...snapshot({ fullReload: true, jsxSnapshot: "", snapshotSeq: 1, events: [] }),
      chatMessages: [{ id: "u-1", role: "user", text: "hi", createdAt: "2026-11-29T00:00:00Z" }],
      droppedGap: { fromSeq: 1, toSeq: 1 },
    });
    expect(live.droppedGap()).toEqual({ fromSeq: 1, toSeq: 1 });
    socket.receive(event(2, { type: "text.delta", text: "Hel" }));
    socket.receive(event(3, { type: "text.delta", text: "lo" }));
    socket.receive(event(4, { type: "input.ack", messageId: "u-1", stage: "model_accepted" }));
    expect(live.chatMessages().map((m) => [m.role, m.text, m.ackStage])).toEqual([
      ["user", "hi", "model_accepted"],
      ["assistant", "Hello", undefined],
    ]);
    socket.receive(
      event(5, { type: "interrupt.result", commandId: "c", stopped: true, resumable: true }),
    );
    expect(live.chatMessages().at(-1)).toMatchObject({
      role: "system",
      text: "中断しました (同一セッション再開可能)",
    });
    socket.receive(event(6, { type: "error", message: "model overloaded" }));
    expect(live.lastError()).toBe("model overloaded");

    socket.receive({ type: "state", state: { ...STATE, status: "finalizing" } });
    expect(live.state()?.status).toBe("finalizing");
    socket.receive({
      type: "chat.append",
      message: { id: "u-2", role: "user", text: "more", createdAt: "2026-11-29T00:00:00Z" },
    });
    expect(live.chatMessages().at(-1)?.id).toBe("u-2");
    socket.receive({ type: "snapshot", fullReload: true }); // malformed: ignored
    expect(live.state()?.status).toBe("finalizing");
    dispose();
  });

  it("sends input and interrupts only over an open socket", () => {
    const { live, socket, dispose } = connect();
    const id = live.sendInput("add a slide", { slideIndex: 0, slideCount: 1 });
    expect(id).toEqual(expect.any(String));
    expect(JSON.parse(socket.sent[0]!)).toEqual({
      type: "input",
      messageId: id,
      text: "add a slide",
      viewContext: { slideIndex: 0, slideCount: 1 },
    });
    flush();
    expect(live.chatMessages().at(-1)).toMatchObject({ id, role: "user", text: "add a slide" });
    live.sendInterrupt();
    expect(JSON.parse(socket.sent[1]!)).toMatchObject({ type: "interrupt" });

    socket.readyState = 3;
    expect(live.sendInput("lost", undefined)).toBeNull();
    live.sendInterrupt();
    flush();
    expect(socket.sent).toHaveLength(2);
    expect(live.lastError()).toBe("WebSocket が未接続のため中断要求を送信できません");
    dispose();
  });
});
