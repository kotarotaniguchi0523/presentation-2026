import { describe, expect, it, vi } from "vite-plus/test";
import { QUICK_EDIT_ATTEMPT, type DoToBrowserMessage } from "../src/protocol";
import {
  ConversationCoordinator,
  type DurableObjectStateLike,
  type WebSocketLike,
} from "../src/session/conversation-do";
import { createFakeDoStorage, putCheckpoint } from "./helpers/fake-do";

class Socket implements WebSocketLike {
  readonly sent: string[] = [];
  closed = false;
  private attachment: unknown = null;
  send(message: string): void {
    this.sent.push(message);
  }
  close(): void {
    this.closed = true;
  }
  serializeAttachment(value: unknown): void {
    this.attachment = value;
  }
  deserializeAttachment(): unknown {
    return this.attachment;
  }
  messages(): DoToBrowserMessage[] {
    return this.sent.map((s) => JSON.parse(s) as DoToBrowserMessage);
  }
}

const DECK = '<Deck title="T"><Slide><Heading>A</Heading></Slide></Deck>';
const EDITED = '<Deck title="T"><Slide><Heading>B</Heading></Slide></Deck>';

/** A conversation whose run 1001 wrote DECK, checkpointed and ended; a browser is watching. */
async function conversationWithDeck(conclusion = "success") {
  const sockets: Record<string, Socket[]> = { browser: [], runner: [] };
  const ctx: DurableObjectStateLike = {
    storage: createFakeDoStorage(),
    acceptWebSocket(ws, tags = []) {
      for (const tag of tags) sockets[tag]!.push(ws as Socket);
    },
    getWebSockets: (tag) => (sockets[tag!] ?? []).filter((s) => !s.closed),
  };
  const coord = new ConversationCoordinator(ctx, () => 1_700_000_000);
  coord.init({ repositoryId: "r1", issueNumber: 5, issueUrl: null, title: "T", targetRepos: [] });
  coord.reserveDispatch("m-run");
  coord.registerDispatchedRun({
    runRef: { repositoryId: "r1", runId: 1001, attempt: 1 },
    initialPromptMessageId: "m-run",
    initialPromptText: "make a deck",
  });
  const runner = new Socket();
  coord.attachSocket(runner, { role: "runner", connectedAt: "", runId: 1001, attempt: 1 });
  const send = (msg: unknown) => coord.handleWebSocketMessage(runner, JSON.stringify(msg));
  send({ type: "runner.hello", runId: 1001, attempt: 1, resumed: false });
  for (const [eventId, payload] of [
    ["e1", { type: "jsx.reset" }],
    ["e2", { type: "jsx.delta", text: DECK }],
    ["e3", { type: "text.delta", text: "done" }],
  ] as const) {
    send({ type: "runner.event", eventId, runId: 1001, attempt: 1, revision: 1, payload });
  }
  expect((await putCheckpoint(coord, coord.getState()!.activeRun!)).status).toBe(200);
  send({
    type: "runner.complete",
    runId: 1001,
    attempt: 1,
    exitCode: 0,
    sessionCheckpoint: "uploaded",
  });
  coord.reconcileCompletedRun(1001, 1, conclusion);
  const browser = new Socket();
  coord.attachSocket(browser, { role: "browser", connectedAt: "" });
  browser.sent.length = 0;
  return { coord, browser };
}

describe("quick edits in the conversation DO", () => {
  it("claims the conversation as editing, so no run or other edit can start", async () => {
    const { coord } = await conversationWithDeck();
    expect(coord.reserveDispatch("q-1", "editing")).toEqual({ ok: true });
    expect(coord.getState()).toMatchObject({ status: "editing", activeRun: null });
    expect(coord.reserveDispatch("q-2", "editing")).toEqual({
      ok: false,
      error: "run_already_active",
    });
    expect(coord.reserveDispatch("m-2")).toEqual({ ok: false, error: "run_already_active" });
    // A failed edit gives the conversation back as it was
    coord.releaseDispatch("q-1");
    expect(coord.getState()!.status).toBe("idle");
    expect(coord.reserveDispatch("m-2")).toEqual({ ok: true });
    expect(coord.getState()!.status).toBe("dispatching");
  });

  it("commits the instruction, the new deck and the summary in one step, as no GitHub run", async () => {
    const { coord, browser } = await conversationWithDeck();
    const before = coord.getState()!;
    expect(before).toMatchObject({ status: "idle", revision: 1, deckEditedSinceCheckpoint: false });
    coord.reserveDispatch("q-1", "editing");
    browser.sent.length = 0;

    const res = coord.commitQuickEdit({
      messageId: "q-1",
      prompt: "A を B に",
      jsx: EDITED,
      summary: "⚡ 修正しました",
    });
    expect(res).toMatchObject({
      ok: true,
      state: {
        status: "idle",
        revision: 2,
        activeRun: null,
        lastCheckpoint: { run: { runId: 1001 } },
        deckEditedSinceCheckpoint: true,
        persistence: { artifactSaved: "unknown", sessionSaved: "saved" },
      },
    });

    const msgs = browser.messages();
    expect(msgs.map((m) => (m.type === "event" ? `event:${m.event.event.type}` : m.type))).toEqual([
      "chat.append",
      "event:jsx.reset",
      "event:jsx.delta",
      "event:text.delta",
      "event:run.status",
      "state",
    ]);
    expect(msgs[0]).toMatchObject({
      message: { id: "q-1", role: "user", text: "A を B に", ackStage: "do_accepted" },
    });
    const events = msgs.flatMap((m) => (m.type === "event" ? [m.event] : []));
    for (const ev of events) {
      expect(ev).toMatchObject({ runId: 2, attempt: QUICK_EDIT_ATTEMPT, revision: 2 });
    }
    expect(events.map((e) => e.event)).toEqual([
      { type: "jsx.reset", reason: "quick_edit" },
      { type: "jsx.delta", text: EDITED },
      { type: "text.delta", text: "⚡ 修正しました" },
      { type: "run.status", status: "idle", detail: "Quick edit applied" },
    ]);
    expect(msgs.at(-1)).toMatchObject({ type: "state", state: res.ok ? res.state : {} });

    expect(coord.getSnapshot()).toMatchObject({ jsx: EDITED, jsxFinalized: true });
    expect(coord.getSnapshot()!.chatMessages.map((m) => [m.role, m.text])).toEqual([
      ["user", "make a deck"],
      ["assistant", "done"],
      ["user", "A を B に"],
      ["assistant", "⚡ 修正しました"],
    ]);
    // A browser that connects now gets the edited deck as finished
    const late = new Socket();
    coord.attachSocket(late, { role: "browser", connectedAt: "" });
    expect(late.messages()[0]).toMatchObject({
      type: "snapshot",
      jsxSnapshot: EDITED,
      jsxFinalized: true,
    });
    // The claim is spent: the same edit cannot commit twice
    expect(
      coord.commitQuickEdit({ messageId: "q-1", prompt: "p", jsx: DECK, summary: "s" }),
    ).toEqual({ ok: false, error: "dispatch_withdrawn" });
  });

  it("sends a large deck in 32K-character pieces and returns to a failed status it found", async () => {
    const { coord, browser } = await conversationWithDeck("failure");
    expect(coord.getState()!.status).toBe("failed");
    const big = `<Deck>${"<Slide><Paragraph>x</Paragraph></Slide>".repeat(2000)}</Deck>`;
    coord.reserveDispatch("q-1", "editing");
    browser.sent.length = 0;
    const res = coord.commitQuickEdit({ messageId: "q-1", prompt: "p", jsx: big, summary: "s" });
    expect(res).toMatchObject({ ok: true, state: { status: "failed" } });
    const deltas = browser
      .messages()
      .flatMap((m) =>
        m.type === "event" && m.event.event.type === "jsx.delta" ? [m.event.event.text] : [],
      );
    expect(deltas.map((d) => d.length)).toEqual([32 * 1024, 32 * 1024, big.length - 64 * 1024]);
    expect(deltas.join("")).toBe(big);
    expect(coord.getSnapshot()!.jsx).toBe(big);
    const status = browser
      .messages()
      .find((m) => m.type === "event" && m.event.event.type === "run.status");
    expect(status).toMatchObject({ event: { event: { status: "failed" } } });
  });

  it("sends no empty piece when the deck is an exact multiple of 32K characters", async () => {
    const { coord, browser } = await conversationWithDeck();
    const slide = "<Slide><Paragraph>x</Paragraph></Slide>";
    const body = "y".repeat(64 * 1024 - "<Deck></Deck>".length - slide.length + 1);
    const jsx = `<Deck>${slide.replace("x", body)}</Deck>`;
    expect(jsx.length).toBe(64 * 1024);
    coord.reserveDispatch("q-1", "editing");
    browser.sent.length = 0;
    coord.commitQuickEdit({ messageId: "q-1", prompt: "p", jsx, summary: "s" });
    const deltas = browser
      .messages()
      .flatMap((m) =>
        m.type === "event" && m.event.event.type === "jsx.delta" ? [m.event.event.text] : [],
      );
    expect(deltas.map((d) => d.length)).toEqual([32 * 1024, 32 * 1024]);
  });

  it("refuses an edit whose claim was cancelled, expired or never made", async () => {
    const { coord } = await conversationWithDeck();
    const commit = (messageId: string) =>
      coord.commitQuickEdit({ messageId, prompt: "p", jsx: EDITED, summary: "s" });
    expect(commit("q-0")).toEqual({ ok: false, error: "dispatch_withdrawn" });

    coord.reserveDispatch("q-1", "editing");
    expect(commit("other")).toEqual({ ok: false, error: "dispatch_withdrawn" });
    // Cancelling an edit needs no GitHub call: nothing is attached
    expect(coord.markRunCancelled()).toMatchObject({
      cancelled: true,
      cancelledRun: null,
      state: { status: "cancelled" },
    });
    expect(commit("q-1")).toEqual({ ok: false, error: "dispatch_withdrawn" });
    expect(coord.getSnapshot()!.jsx).toBe(DECK);

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
      coord.reserveDispatch("q-2", "editing");
      vi.setSystemTime(new Date("2026-12-01T00:01:00Z"));
      expect(commit("q-2")).toEqual({ ok: false, error: "dispatch_withdrawn" });
      expect(coord.getState()!.status).toBe("cancelled");
    } finally {
      vi.useRealTimers();
    }
    expect(coord.getSnapshot()!.jsx).toBe(DECK);
  });

  it("refuses before the conversation exists", () => {
    const coord = new ConversationCoordinator({
      storage: createFakeDoStorage(),
      acceptWebSocket() {},
      getWebSockets: () => [],
    });
    expect(coord.commitQuickEdit({ messageId: "q", prompt: "p", jsx: "", summary: "" })).toEqual({
      ok: false,
      error: "not_initialized",
    });
  });

  it("tells a run more than the chat shows when the Worker asks it to", async () => {
    const { coord, browser } = await conversationWithDeck();
    coord.reserveDispatch("m-2");
    coord.registerDispatchedRun({
      runRef: { repositoryId: "r1", runId: 2001, attempt: 1 },
      initialPromptMessageId: "m-2",
      initialPromptText: "仕上げて",
      instructionText: "[deck]\n仕上げて",
    });
    expect(browser.messages().find((m) => m.type === "chat.append")).toMatchObject({
      message: { id: "m-2", text: "仕上げて" },
    });
    const runner = new Socket();
    coord.attachSocket(runner, { role: "runner", connectedAt: "", runId: 2001, attempt: 1 });
    coord.handleWebSocketMessage(
      runner,
      JSON.stringify({ type: "runner.hello", runId: 2001, attempt: 1, resumed: true }),
    );
    const inputs = runner.sent
      .map((m) => JSON.parse(m) as { type: string; messageId?: string; text?: string })
      .filter((m) => m.type === "do.input");
    expect(inputs).toEqual([{ type: "do.input", messageId: "m-2", text: "[deck]\n仕上げて" }]);
  });

  it("forgets the edit once a run that was handed the deck checkpoints, but not before", async () => {
    const { coord } = await conversationWithDeck();
    coord.reserveDispatch("q-1", "editing");
    coord.commitQuickEdit({ messageId: "q-1", prompt: "p", jsx: EDITED, summary: "s" });

    const runOnce = async (runId: number, conclusion: string, saved: boolean) => {
      coord.reserveDispatch(`m-${runId}`);
      const run = { repositoryId: "r1", runId, attempt: 1 };
      coord.registerDispatchedRun({
        runRef: run,
        initialPromptMessageId: `m-${runId}`,
        initialPromptText: "more",
      });
      if (saved) expect((await putCheckpoint(coord, run)).status).toBe(200);
      const runner = new Socket();
      coord.attachSocket(runner, { role: "runner", connectedAt: "", runId, attempt: 1 });
      coord.handleWebSocketMessage(
        runner,
        JSON.stringify({
          type: "runner.complete",
          runId,
          attempt: 1,
          exitCode: 0,
          sessionCheckpoint: saved ? "uploaded" : "failed",
        }),
      );
      return coord.reconcileCompletedRun(runId, 1, conclusion);
    };
    expect(await runOnce(2001, "failure", false)).toMatchObject({
      state: { status: "failed", deckEditedSinceCheckpoint: true },
    });
    expect(await runOnce(2002, "success", false)).toMatchObject({
      state: { status: "idle", deckEditedSinceCheckpoint: true },
    });
    // Saved by a run whose workflow then fails: discarded, so the edit still stands
    expect(await runOnce(2003, "failure", true)).toMatchObject({
      state: {
        status: "failed",
        deckEditedSinceCheckpoint: true,
        lastCheckpoint: { run: { runId: 1001 } },
      },
    });
    // Saved by a run that succeeds: its session has seen the deck
    expect(await runOnce(2004, "success", true)).toMatchObject({
      state: {
        status: "idle",
        deckEditedSinceCheckpoint: false,
        lastCheckpoint: { run: { runId: 2004 } },
      },
    });
  });
});
