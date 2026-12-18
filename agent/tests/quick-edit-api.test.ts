import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { QUICK_EDIT_ERROR_STATUS, type WorkerEnv } from "../src/worker/orpc";
import { putCheckpoint } from "./helpers/fake-do";
import { createWorkerHarness } from "./helpers/worker";

const DECK =
  '<Deck title="発表">\n<Slide><Heading>表紙</Heading></Slide>\n<Slide><Heading>課題</Heading><List><Item>遅い</Item></List></Slide>\n</Deck>';
const FIXED_SLIDE = "<Slide><Heading>課題</Heading><List><Item>速い</Item></List></Slide>";

function sse(...texts: string[]): ReadableStream<Uint8Array> {
  const body = texts.map((t) => `data: ${JSON.stringify({ response: t })}\n\n`).join("");
  return new Response(`${body}data: [DONE]\n\n`).body!;
}

/** A Workers AI binding that answers every call with `reply` and records the calls. */
function fakeAi(reply: () => ReadableStream<Uint8Array> | Promise<ReadableStream<Uint8Array>>) {
  const calls: Array<{ model: string; inputs: Record<string, unknown> }> = [];
  const ai = {
    async run(model: string, inputs: Record<string, unknown>) {
      calls.push({ model, inputs });
      return reply();
    },
  } as unknown as Ai;
  return { ai, calls };
}

/** Issue #12 with DECK written and checkpointed by run 7001, now idle. */
async function harnessWithDeck(env: Partial<WorkerEnv> = {}) {
  const h = await createWorkerHarness({
    env,
    github: {
      async getWorkflowRun(runId) {
        return { runId, attempt: 1, status: "completed", conclusion: "success", htmlUrl: "" };
      },
    },
  });
  await h.client.conversations.create({ title: "T", prompt: "first", messageId: "m-1" });
  const coord = h.conversation(12);
  const runner = {
    send() {},
    close() {},
    serializeAttachment() {},
    deserializeAttachment: () => attachment,
  };
  const attachment = { role: "runner" as const, connectedAt: "", runId: 7001, attempt: 1 };
  coord.attachSocket(runner, attachment);
  const send = (msg: unknown) => coord.handleWebSocketMessage(runner, JSON.stringify(msg));
  send({
    type: "runner.event",
    eventId: "e1",
    runId: 7001,
    attempt: 1,
    revision: 1,
    payload: { type: "jsx.delta", text: DECK },
  });
  expect((await putCheckpoint(coord, coord.getState()!.activeRun!)).status).toBe(200);
  send({
    type: "runner.complete",
    runId: 7001,
    attempt: 1,
    exitCode: 0,
    sessionCheckpoint: "uploaded",
  });
  await h.client.conversations.reconcile({ issueNumber: 12 });
  expect(coord.getState()).toMatchObject({
    status: "idle",
    lastCheckpoint: { run: { runId: 7001 } },
  });
  return h;
}

const VIEW_SLIDE_2 = { slideIndex: 1, slideCount: 2 };

describe("conversations.quickEdit", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("rewrites the viewed slide with Workers AI and commits it without a GitHub run", async () => {
    const { ai, calls } = fakeAi(() => sse(FIXED_SLIDE.slice(0, 20), FIXED_SLIDE.slice(20)));
    const h = await harnessWithDeck({ AI: ai });
    const res = await h.client.conversations.quickEdit({
      issueNumber: 12,
      prompt: "速くして",
      messageId: "q-1",
      viewContext: VIEW_SLIDE_2,
      scope: "slide",
      provider: "workers-ai",
    });
    expect(res).toMatchObject({
      applied: true,
      scope: "slide",
      summary: expect.stringMatching(
        /^⚡ クイック修正: スライド 2 を修正しました — Workers AI @cf\/google\/gemma-4-26b-a4b-it・\d+\.\d 秒$/,
      ),
      state: { status: "idle", revision: 2, activeRun: null, deckEditedSinceCheckpoint: true },
    });
    expect(calls.map((c) => c.model)).toEqual(["@cf/google/gemma-4-26b-a4b-it"]);
    const snapshot = await h.client.conversations.get({ issueNumber: 12 });
    expect(snapshot.jsx).toBe(DECK.replace("遅い", "速い"));
    expect(snapshot.chatMessages.at(-2)).toMatchObject({
      id: "q-1",
      role: "user",
      text: "速くして",
    });
    expect(snapshot.chatMessages.at(-1)).toMatchObject({ role: "assistant", text: res.summary });
    // Only the run that wrote the deck went to GitHub
    expect(h.calls.dispatches).toHaveLength(1);
    expect(h.calls.cancelled).toEqual([]);
  });

  it("uses the configured models", async () => {
    const { ai, calls } = fakeAi(() =>
      sse(`<Deck title="発表"><Slide><Heading>1 枚</Heading></Slide></Deck>`),
    );
    const h = await harnessWithDeck({ AI: ai, FAST_PATH_MODEL: "@cf/zai-org/glm-4.7-flash" });
    expect((await h.client.config.get()).quickEdit).toEqual({
      workersAiModel: "@cf/zai-org/glm-4.7-flash",
      geminiModel: null,
      claudeModel: null,
    });
    const res = await h.client.conversations.quickEdit({
      issueNumber: 12,
      prompt: "1 枚にまとめて",
      messageId: "q-1",
      scope: "deck",
      viewContext: VIEW_SLIDE_2,
    });
    expect(res).toMatchObject({ applied: true, scope: "deck", state: { revision: 2 } });
    expect(calls.map((c) => c.model)).toEqual(["@cf/zai-org/glm-4.7-flash"]);
  });

  it("uses Gemini only when its key is set and the request asks for it", async () => {
    const { ai, calls } = fakeAi(() => sse(FIXED_SLIDE));
    const plain = await harnessWithDeck({ AI: ai });
    await expect(
      plain.client.conversations.quickEdit({
        issueNumber: 12,
        prompt: "p",
        messageId: "q-1",
        viewContext: VIEW_SLIDE_2,
        provider: "gemini",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Gemini is not configured on this Worker",
      data: { error: "gemini_not_configured" },
    });
    // Refused before the conversation was claimed
    expect(plain.conversation(12).getState()!.status).toBe("idle");

    const requests: Request[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(new Request(input, init));
      const chunk = {
        candidates: [{ content: { role: "model", parts: [{ text: FIXED_SLIDE }] } }],
      };
      return new Response(`data: ${JSON.stringify(chunk)}\r\n\r\n`, {
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    const h = await harnessWithDeck({ AI: ai, GEMINI_API_KEY: "g-key" });
    expect((await h.client.config.get()).quickEdit).toEqual({
      workersAiModel: "@cf/google/gemma-4-26b-a4b-it",
      geminiModel: "gemini-4-neon",
      claudeModel: null,
    });
    const res = await h.client.conversations.quickEdit({
      issueNumber: 12,
      prompt: "速くして",
      messageId: "q-1",
      viewContext: VIEW_SLIDE_2,
      provider: "gemini",
    });
    expect(res.summary).toContain("— Gemini gemini-4-neon・");
    expect(requests[0]!.url).toContain("models/gemini-4-neon:streamGenerateContent");
    expect(requests[0]!.headers.get("x-goog-api-key")).toBe("g-key");
    expect(calls).toEqual([]);

    const custom = await harnessWithDeck({
      AI: ai,
      GEMINI_API_KEY: "g-key",
      FAST_PATH_GEMINI_MODEL: "gemini-4-hydrogen",
    });
    expect((await custom.client.config.get()).quickEdit.geminiModel).toBe("gemini-4-hydrogen");
    await custom.client.conversations.quickEdit({
      issueNumber: 12,
      prompt: "速くして",
      messageId: "q-1",
      viewContext: VIEW_SLIDE_2,
      provider: "gemini",
    });
    expect(requests.at(-1)!.url).toContain("models/gemini-4-hydrogen:streamGenerateContent");
  });

  it("uses Claude only when its federated credential is bound and the request asks for it", async () => {
    const { ai, calls } = fakeAi(() => sse(FIXED_SLIDE));
    const plain = await harnessWithDeck({ AI: ai });
    expect((await plain.client.config.get()).quickEdit.claudeModel).toBeNull();
    await expect(
      plain.client.conversations.quickEdit({
        issueNumber: 12,
        prompt: "p",
        messageId: "q-1",
        viewContext: VIEW_SLIDE_2,
        provider: "claude",
      }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Claude is not configured on this Worker",
      data: { error: "claude_not_configured" },
    });
    expect(plain.conversation(12).getState()!.status).toBe("idle");

    const requests: Request[] = [];
    const event = (type: string, data: Record<string, unknown>) =>
      `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
    const CLAUDE = {
      async fetch(input: RequestInfo | URL, init?: RequestInit) {
        requests.push(new Request(input, init));
        return new Response(
          [
            event("message_start", {
              message: {
                id: "msg_1",
                type: "message",
                role: "assistant",
                model: "claude-sonnet-5-5",
                content: [],
                stop_reason: null,
                usage: { input_tokens: 1, output_tokens: 0 },
              },
            }),
            event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
            event("content_block_delta", {
              index: 0,
              delta: { type: "text_delta", text: FIXED_SLIDE },
            }),
            event("content_block_stop", { index: 0 }),
            event("message_delta", {
              delta: { stop_reason: "end_turn" },
              usage: { output_tokens: 1 },
            }),
            event("message_stop", {}),
          ].join(""),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      },
    };
    const h = await harnessWithDeck({ AI: ai, CLAUDE });
    expect((await h.client.config.get()).quickEdit).toEqual({
      workersAiModel: "@cf/google/gemma-4-26b-a4b-it",
      geminiModel: null,
      claudeModel: "claude-sonnet-5-5",
    });
    const res = await h.client.conversations.quickEdit({
      issueNumber: 12,
      prompt: "速くして",
      messageId: "q-1",
      viewContext: VIEW_SLIDE_2,
      provider: "claude",
    });
    expect(res).toMatchObject({ applied: true });
    expect(res.summary).toContain("— Claude claude-sonnet-5-5・");
    expect(requests.map((r) => r.url)).toEqual(["https://api.anthropic.com/v1/messages"]);
    expect(calls).toEqual([]);
  });

  it("needs the Workers AI binding for the default provider", async () => {
    const h = await harnessWithDeck({ AI: undefined });
    await expect(
      h.client.conversations.quickEdit({ issueNumber: 12, prompt: "p", messageId: "q-1" }),
    ).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      message: "Workers AI is not bound to this Worker",
      data: { error: "workers_ai_unavailable" },
    });
    expect(h.conversation(12).getState()!.status).toBe("idle");
  });

  it("never overlaps a run", async () => {
    const { ai, calls } = fakeAi(() => sse(FIXED_SLIDE));
    const h = await harnessWithDeck({ AI: ai });
    await h.client.conversations.continue({ issueNumber: 12, prompt: "more", messageId: "m-2" });
    await expect(
      h.client.conversations.quickEdit({ issueNumber: 12, prompt: "p", messageId: "q-1" }),
    ).rejects.toMatchObject({ code: "CONFLICT", data: { error: "run_already_active" } });
    expect(calls).toEqual([]);
  });

  it("leaves the deck and the conversation as they were when the reply is not a valid edit", async () => {
    const { ai } = fakeAi(() => sse("<Slide><div>raw HTML</div></Slide>"));
    const h = await harnessWithDeck({ AI: ai });
    const before = await h.client.conversations.get({ issueNumber: 12 });
    await expect(
      h.client.conversations.quickEdit({
        issueNumber: 12,
        prompt: "p",
        messageId: "q-1",
        viewContext: VIEW_SLIDE_2,
      }),
    ).rejects.toMatchObject({
      code: "UNPROCESSABLE_CONTENT",
      data: { error: "invalid_output", detail: expect.stringContaining("div") },
    });
    expect(h.rpcStatuses.at(-1)).toBe(422);
    const after = await h.client.conversations.get({ issueNumber: 12 });
    expect(after.jsx).toBe(before.jsx);
    expect(after.chatMessages).toEqual(before.chatMessages);
    expect(after.state).toMatchObject({ status: "idle", revision: before.state.revision });
  });

  it("commits nothing when the model gives the slide back unchanged", async () => {
    const { ai } = fakeAi(() =>
      sse("<Slide><Heading>課題</Heading><List><Item>遅い</Item></List></Slide>"),
    );
    const h = await harnessWithDeck({ AI: ai });
    expect(
      await h.client.conversations.quickEdit({
        issueNumber: 12,
        prompt: "p",
        messageId: "q-1",
        viewContext: VIEW_SLIDE_2,
      }),
    ).toEqual({ applied: false, scope: "slide", summary: null, state: null });
    expect(h.conversation(12).getState()).toMatchObject({ status: "idle", revision: 1 });
  });

  it("reports model and request failures with their codes", async () => {
    const failing = await harnessWithDeck({
      AI: { run: async () => Promise.reject(new Error("capacity")) } as unknown as Ai,
    });
    await expect(
      failing.client.conversations.quickEdit({
        issueNumber: 12,
        prompt: "p",
        messageId: "q-1",
        viewContext: VIEW_SLIDE_2,
      }),
    ).rejects.toMatchObject({
      code: "BAD_GATEWAY",
      data: { error: "provider_failed", detail: "capacity" },
    });
    expect(failing.conversation(12).getState()!.status).toBe("idle");

    const { ai } = fakeAi(() => sse(FIXED_SLIDE));
    const h = await harnessWithDeck({ AI: ai });
    await expect(
      h.client.conversations.quickEdit({
        issueNumber: 12,
        prompt: "p",
        messageId: "q-2",
        viewContext: { slideIndex: 5, slideCount: 6 },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", data: { error: "slide_out_of_range" } });

    await expect(
      h.client.conversations.quickEdit({ issueNumber: 12, prompt: "p", messageId: "q-3" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", data: { error: "no_slide_in_view" } });
    expect(h.conversation(12).getState()!.status).toBe("idle");

    const empty = await createWorkerHarness({ env: { AI: ai } });
    await empty.client.conversations.create({ title: "T", prompt: "p", messageId: "m-1" });
    await empty.client.conversations.cancel({ issueNumber: 12 });
    await expect(
      empty.client.conversations.quickEdit({ issueNumber: 12, prompt: "p", messageId: "q-1" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", data: { error: "no_deck" } });
    await expect(
      empty.client.conversations.quickEdit({ issueNumber: 99, prompt: "p", messageId: "q-1" }),
    ).rejects.toMatchObject({ code: "CONFLICT", data: { error: "not_initialized" } });

    expect(QUICK_EDIT_ERROR_STATUS).toEqual({
      no_deck: "BAD_REQUEST",
      slide_out_of_range: "BAD_REQUEST",
      no_slide_in_view: "BAD_REQUEST",
      invalid_output: "UNPROCESSABLE_CONTENT",
      locate_failed: "UNPROCESSABLE_CONTENT",
      verify_failed: "UNPROCESSABLE_CONTENT",
      provider_failed: "BAD_GATEWAY",
      provider_timeout: "GATEWAY_TIMEOUT",
    });
  });

  it("refuses to commit an edit cancelled while the model was answering", async () => {
    let answer!: (stream: ReadableStream<Uint8Array>) => void;
    const { ai } = fakeAi(() => new Promise((resolve) => (answer = resolve)));
    const h = await harnessWithDeck({ AI: ai });
    const pending = h.client.conversations.quickEdit({
      issueNumber: 12,
      prompt: "p",
      messageId: "q-1",
      viewContext: VIEW_SLIDE_2,
    });
    await vi.waitFor(() => expect(h.conversation(12).getState()!.status).toBe("editing"));
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    const cancelled = await h.client.conversations.cancel({ issueNumber: 12 });
    expect(cancelled).toMatchObject({ cancelled: true, unstoppedRunIds: [] });
    answer(sse(FIXED_SLIDE));
    await expect(pending).rejects.toMatchObject({
      code: "CONFLICT",
      data: { error: "dispatch_withdrawn" },
    });
    expect(h.calls.cancelled).toEqual([]);
    expect((await h.client.conversations.get({ issueNumber: 12 })).jsx).toBe(DECK);
  });

  it("tells the next run the quick-edited deck until a run checkpoints it", async () => {
    const { ai } = fakeAi(() => sse(FIXED_SLIDE));
    const h = await harnessWithDeck({ AI: ai });
    await h.client.conversations.quickEdit({
      issueNumber: 12,
      prompt: "速くして",
      messageId: "q-1",
      viewContext: VIEW_SLIDE_2,
    });
    const coord = h.conversation(12);
    // What each run is told goes to the DO with its dispatch (and reaches the runner from there)
    const registered = vi.spyOn(coord, "registerDispatchedRun");
    const lastRegistration = () => registered.mock.calls.at(-1)![0];

    await h.client.conversations.continue({
      issueNumber: 12,
      prompt: "仕上げて",
      messageId: "m-2",
    });
    expect(lastRegistration()).toMatchObject({
      initialPromptText: "仕上げて",
      instructionText: `[Deck changed outside this session] The slide deck changed after your last checkpoint. This is the current deck; revise it, not the one you last wrote:\n\n\`\`\`jsx\n${DECK.replace("遅い", "速い")}\n\`\`\`\n\n仕上げて`,
    });

    // That run saves a checkpoint, so the next one is told nothing extra
    const runId = 7002;
    expect((await putCheckpoint(coord, coord.getState()!.activeRun!)).status).toBe(200);
    const attachment = { role: "runner" as const, connectedAt: "", runId, attempt: 1 };
    const runner = {
      send() {},
      close() {},
      serializeAttachment() {},
      deserializeAttachment: () => attachment,
    };
    coord.attachSocket(runner, attachment);
    coord.handleWebSocketMessage(
      runner,
      JSON.stringify({
        type: "runner.complete",
        runId,
        attempt: 1,
        exitCode: 0,
        sessionCheckpoint: "uploaded",
      }),
    );
    expect((await h.client.conversations.reconcile({ issueNumber: 12 })).state).toMatchObject({
      deckEditedSinceCheckpoint: false,
      lastCheckpoint: { run: { runId } },
    });
    // The chat shows what the user wrote, not the deck
    const chat = (await h.client.conversations.get({ issueNumber: 12 })).chatMessages;
    expect(chat.find((m) => m.id === "m-2")?.text).toBe("仕上げて");
    await h.client.conversations.continue({
      issueNumber: 12,
      prompt: "もう一度",
      messageId: "m-3",
    });
    expect(lastRegistration()).toMatchObject({ initialPromptText: "もう一度" });
    expect(lastRegistration().instructionText).toBeUndefined();
  });
});
