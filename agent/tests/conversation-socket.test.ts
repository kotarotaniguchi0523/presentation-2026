// @vitest-environment happy-dom
import { createRoot, createSignal, flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { PreviewHostMessage, RunEvent, SessionState } from "../src/protocol";
import type { PreviewBridgeHandle } from "../src/ui/SlidePreviewFrame";
import { createConversationSocket } from "../src/ui/useConversationSocket";

class FakeSocket {
  static instances: FakeSocket[] = [];
  closed = false;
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
    this.closed = true;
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
  lastCheckpoint: null,
  pendingCheckpoint: null,
  lastDeckRun: null,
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

  it("replaces everything on a full reload and shows it in an attached preview", () => {
    const { live, socket, previews, bridge, dispose } = connect();
    live.setPreviewBridge(bridge);
    socket.receive(
      snapshot({ fullReload: true, jsxSnapshot: "<Old>", snapshotSeq: 5, events: [] }),
    );
    socket.receive(
      snapshot({ fullReload: true, jsxSnapshot: "<New>", snapshotSeq: 1, events: [] }),
    );
    expect(live.jsxSnapshot()).toBe("<New>");
    expect(live.state()).toEqual(STATE);
    expect(previews.at(-1)).toEqual({
      channel: "suraido-preview",
      type: "jsx.snapshot",
      revision: 1,
      text: "<New>",
      finalized: false,
    });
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
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(JSON.parse(socket.sent[0]!)).toEqual({
      type: "input",
      messageId: id,
      text: "add a slide",
      viewContext: { slideIndex: 0, slideCount: 1 },
    });
    flush();
    expect(live.chatMessages().at(-1)).toMatchObject({ id, role: "user", text: "add a slide" });
    live.sendInterrupt();
    expect(JSON.parse(socket.sent[1]!)).toEqual({
      type: "interrupt",
      commandId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });

    socket.readyState = 3;
    expect(live.sendInput("lost", undefined)).toBeNull();
    live.sendInterrupt();
    flush();
    expect(socket.sent).toHaveLength(2);
    expect(live.lastError()).toBe("WebSocket が未接続のため中断要求を送信できません");
    dispose();
  });

  it("asks the live run to end only over an open socket, and says so when it cannot", () => {
    const { live, socket, dispose } = connect();
    expect(live.sendClose()).toBe(true);
    expect(JSON.parse(socket.sent[0]!)).toEqual({
      type: "close",
      commandId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    flush();
    expect(live.lastError()).toBeNull();

    socket.readyState = 3;
    expect(live.sendClose()).toBe(false);
    flush();
    expect(socket.sent).toHaveLength(1);
    expect(live.lastError()).toBe("WebSocket が未接続のため Run の終了を要求できません");
    dispose();
  });

  function mount(issue: () => number | null) {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeSocket);
    let dispose!: () => void;
    const live = createRoot((d) => {
      dispose = d;
      return createConversationSocket(issue);
    });
    return { live, dispose };
  }

  it("starts empty and disconnected, connects over ws: or wss:, and reports the connection state", () => {
    const { live, dispose } = mount(() => 4);
    // What the page's first render shows, before the connection effect has run
    expect([
      live.state(),
      live.chatMessages(),
      live.jsxSnapshot(),
      live.lastError(),
      live.droppedGap(),
    ]).toEqual([null, [], "", null, null]);
    expect(live.socketState()).toBe("disconnected");
    flush();
    expect(live.socketState()).toBe("connecting");
    const socket = FakeSocket.instances.at(-1)!;
    expect(socket.url).toBe(`ws://${window.location.host}/ws/browser/4?afterSeq=0`);
    socket.open();
    flush();
    expect(live.socketState()).toBe("connected");
    socket.onerror?.();
    flush();
    expect(live.lastError()).toBe("WebSocket 通信エラーが発生しました");
    dispose();

    vi.stubGlobal("location", { protocol: "https:", host: "agent.example" });
    const secure = mount(() => 4);
    flush();
    expect(FakeSocket.instances.at(-1)!.url).toBe("wss://agent.example/ws/browser/4?afterSeq=0");
    secure.dispose();
  });

  it("reconnects with exponential backoff capped at 15s, and resets the backoff once connected", () => {
    const { live, dispose } = mount(() => 4);
    flush();
    const opened = () => FakeSocket.instances.length;
    const dropAndWait = (ms: number) => {
      FakeSocket.instances.at(-1)!.drop();
      flush();
      expect(live.socketState()).toBe("reconnecting");
      vi.advanceTimersByTime(ms - 1);
      const before = opened();
      vi.advanceTimersByTime(1);
      flush();
      expect(opened()).toBe(before + 1);
      expect(live.socketState()).toBe("reconnecting");
    };
    dropAndWait(1000);
    dropAndWait(2000);
    dropAndWait(4000);
    dropAndWait(8000);
    dropAndWait(15_000);
    dropAndWait(15_000);
    FakeSocket.instances.at(-1)!.open();
    flush();
    expect(live.socketState()).toBe("connected");
    dropAndWait(1000);
    dispose();
  });

  it("closes the socket and cancels a pending retry when the page goes away", () => {
    const { live, dispose } = mount(() => 1);
    flush();
    const socket = FakeSocket.instances.at(-1)!;
    socket.open();
    socket.drop(); // a retry is now pending
    flush();
    expect(live.socketState()).toBe("reconnecting");
    dispose();
    expect(socket.closed).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.instances).toEqual([socket]);
    // Late events from the closed socket change nothing
    socket.onopen?.();
    flush();
    expect(live.socketState()).toBe("reconnecting");
    const other = mount(() => 2);
    flush();
    const second = FakeSocket.instances.at(-1)!;
    second.open();
    flush();
    other.dispose();
    second.onclose?.();
    flush();
    expect(other.live.socketState()).toBe("connected");
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.instances).toHaveLength(2);
  });

  it("clears the previous conversation and does not connect without one", () => {
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", FakeSocket);
    let setNum!: (n: number | null) => void;
    let dispose!: () => void;
    const previews: PreviewHostMessage[] = [];
    const live = createRoot((d) => {
      dispose = d;
      const [num, set] = createSignal<number | null>(1);
      setNum = set;
      return createConversationSocket(num);
    });
    flush();
    const first = FakeSocket.instances.at(-1)!;
    first.open();
    first.receive({
      ...snapshot({ fullReload: true, jsxSnapshot: "<A>", snapshotSeq: 3, events: [] }),
      chatMessages: [{ id: "u-1", role: "user", text: "hi", createdAt: "2026-11-29T00:00:00Z" }],
      droppedGap: { fromSeq: 1, toSeq: 2 },
    });
    expect(live.state()?.issueNumber).toBe(1);
    first.onerror?.();
    first.receive({ type: "event", event: delta(4, "<B>") });
    live.setPreviewBridge({ post: (m) => previews.push(m), navigate() {} });
    first.drop();

    setNum(2);
    flush();
    expect(first.closed).toBe(true);
    // Closing still delivers the old socket's error/message events; they must not leak in
    first.onerror?.();
    first.onmessage?.({
      data: JSON.stringify(
        snapshot({ fullReload: true, jsxSnapshot: "<Stale>", snapshotSeq: 1, events: [] }),
      ),
    });
    flush();
    const second = FakeSocket.instances.at(-1)!;
    expect(second.url).toMatch(/\/ws\/browser\/2\?afterSeq=0$/);
    expect([
      live.state(),
      live.chatMessages(),
      live.jsxSnapshot(),
      live.lastError(),
      live.droppedGap(),
    ]).toEqual([null, [], "", null, null]);
    expect(previews.at(-1)).toEqual({
      channel: "suraido-preview",
      type: "jsx.snapshot",
      revision: 0,
      text: "",
      finalized: false,
    });
    vi.advanceTimersByTime(60_000); // the first conversation's retry never fires
    expect(FakeSocket.instances.filter((s) => s.url.includes("/ws/browser/1"))).toHaveLength(1);

    setNum(null);
    flush();
    expect(second.closed).toBe(true);
    expect(live.socketState()).toBe("disconnected");
    expect(FakeSocket.instances.at(-1)).toBe(second);
    dispose();
  });

  it("ignores binary frames and ends the preview when the run finishes or starts finalizing", () => {
    const { live, socket, previews, bridge, dispose } = connect();
    live.setPreviewBridge(bridge);
    socket.receive(snapshot({ fullReload: true, jsxSnapshot: "<A>", snapshotSeq: 1, events: [] }));
    socket.onmessage?.({ data: new ArrayBuffer(4) as unknown as string });
    flush();
    expect(live.jsxSnapshot()).toBe("<A>");
    socket.receive(event(2, { type: "run.status", status: "running" }));
    expect(previews.at(-1)?.type).toBe("jsx.snapshot");
    socket.receive(event(3, { type: "run.status", status: "finalizing" }));
    expect(previews.at(-1)).toEqual({ channel: "suraido-preview", type: "end", revision: 2 });
    // A preview that reloads afterwards gets the deck as final
    live.setPreviewBridge(bridge);
    expect(previews.at(-1)).toMatchObject({ type: "jsx.snapshot", finalized: true });
    // Dropping the bridge does not replay to anything
    const count = previews.length;
    live.setPreviewBridge(null);
    expect(previews).toHaveLength(count);
    dispose();
  });

  it("ends the preview after a quick edit, whatever status the conversation returns to", () => {
    const { live, socket, previews, bridge, dispose } = connect();
    live.setPreviewBridge(bridge);
    socket.receive(snapshot({ fullReload: true, jsxSnapshot: "<A>", snapshotSeq: 1, events: [] }));
    const quick = (seq: number, payload: RunEvent["event"]) => ({
      type: "event",
      event: { version: 1, runId: 3, attempt: 0, seq, revision: 3, event: payload },
    });
    socket.receive(quick(2, { type: "jsx.reset", reason: "quick_edit" }));
    socket.receive(quick(3, { type: "jsx.delta", text: "<B>" }));
    socket.receive(
      quick(4, { type: "run.status", status: "failed", detail: "Quick edit applied" }),
    );
    expect(live.jsxSnapshot()).toBe("<B>");
    expect(previews.at(-1)).toEqual({ channel: "suraido-preview", type: "end", revision: 3 });
    // A GitHub run that fails leaves its preview as it was
    socket.receive({
      type: "event",
      event: { ...delta(5, "<C>"), event: { type: "run.status", status: "failed" } },
    });
    expect(previews.at(-1)).toEqual({ channel: "suraido-preview", type: "end", revision: 3 });
    expect(previews.filter((p) => p.type === "end")).toHaveLength(1);
    dispose();
  });

  it("describes every interrupt outcome and keeps one copy of a re-sent chat message", () => {
    const { live, socket, dispose } = connect();
    socket.receive(snapshot({ fullReload: true, jsxSnapshot: "", snapshotSeq: 1, events: [] }));
    socket.receive(
      event(2, {
        type: "interrupt.result",
        commandId: "a",
        stopped: true,
        resumable: false,
        detail: "SIGINT",
      }),
    );
    socket.receive(
      event(3, {
        type: "interrupt.result",
        commandId: "b",
        stopped: false,
        resumable: false,
        detail: "no child",
      }),
    );
    socket.receive(
      event(4, { type: "interrupt.result", commandId: "c", stopped: false, resumable: false }),
    );
    expect(live.chatMessages().map((m) => [m.id, m.text])).toEqual([
      ["sys-2", "中断しました (新規Runが必要): SIGINT"],
      ["sys-3", "中断失敗: no child"],
      ["sys-4", "中断失敗: unknown"],
    ]);
    socket.receive(event(5, { type: "text.delta", text: "a" }));
    expect(live.chatMessages().at(-1)).toMatchObject({ id: "assistant-5", role: "assistant" });

    const message = { id: "u-9", role: "user", text: "first", createdAt: "2026-11-29T00:00:00Z" };
    socket.receive({ type: "chat.append", message });
    socket.receive({
      type: "chat.append",
      message: { ...message, text: "updated", ackStage: "do_accepted" },
    });
    expect(live.chatMessages().filter((m) => m.id === "u-9")).toEqual([
      { ...message, text: "updated", ackStage: "do_accepted" },
    ]);
    socket.receive({ type: "error", message: "rate limited", code: "x" });
    expect(live.lastError()).toBe("rate limited");
    socket.onmessage?.({ data: "{not json" });
    flush();
    expect(live.lastError()).toBe("rate limited");
    dispose();
  });

  it("falls back to time-based ids where crypto.randomUUID is unavailable, and says why input was lost", () => {
    const { live, socket, dispose } = connect();
    vi.stubGlobal("crypto", {});
    vi.setSystemTime(1_700_000_000_000);
    expect(live.sendInput("x")).toBe("msg-1700000000000");
    live.sendInterrupt();
    expect(JSON.parse(socket.sent[1]!)).toEqual({
      type: "interrupt",
      commandId: "int-1700000000000",
    });
    live.sendClose();
    expect(JSON.parse(socket.sent[2]!)).toEqual({
      type: "close",
      commandId: "close-1700000000000",
    });
    socket.readyState = 3;
    expect(live.sendInput("y")).toBeNull();
    flush();
    expect(live.lastError()).toBe("WebSocket が未接続のため直接入力できません");
    dispose();
  });
});
