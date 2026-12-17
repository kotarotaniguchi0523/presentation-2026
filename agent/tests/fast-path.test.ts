import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { parseSlideDeck } from "../src/slides/deck-edit";
import { formatSlideJsxContract } from "../src/slides/schema";
import { RUN_INSTRUCTION_MAX_CHARS, withCurrentDeck } from "../src/worker/fast-path/deck-sync";
import { buildDeckEditPrompt, buildSlideEditPrompt } from "../src/worker/fast-path/prompt";
import {
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_WORKERS_AI_MODEL,
  createClaudeProvider,
  createGeminiProvider,
  createWorkersAiProvider,
  loadGeminiModels,
  readWorkersAiStream,
  type AiRunner,
  type FastPathProvider,
  type GeminiModels,
  type SlideEditRequest,
} from "../src/worker/fast-path/providers";
import {
  MAX_TARGET_SLIDES,
  quickEditTargets,
  runQuickEdit,
} from "../src/worker/fast-path/quick-edit";

const encoder = new TextEncoder();

function byteStream(parts: Array<string | Uint8Array>): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const p of parts) controller.enqueue(typeof p === "string" ? encoder.encode(p) : p);
      controller.close();
    },
  });
}

async function collect(stream: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const s of stream) out.push(s);
  return out;
}

const REQUEST: SlideEditRequest = { system: "SYS", user: "USER", maxOutputTokens: 123 };

describe("Workers AI provider", () => {
  it("reads both event shapes from a stream split anywhere, and skips everything else", async () => {
    const kanji = encoder.encode("漢"); // three bytes, split across two chunks below
    const usage: unknown[] = [];
    const out = await collect(
      readWorkersAiStream(
        byteStream([
          ': keep-alive\nevent: message\ndata: {"response":"<Sli',
          'de>"}\n\ndata: {"choices":[{"delta":{"reasoning_content":"hmm","content":""}}]}\r\n',
          'data: {"choices":[{"delta":{"content":"',
          kanji.slice(0, 2),
          kanji.slice(2),
          '"}}]}\ndata: not json\ndata: {"choices":[]}\n',
          // Only data lines are events, whatever follows the field name
          'event{"response":"not an event"}\n',
          'data: {"choices":[{"delta":"junk","message":{"content":"/"}}]}\n',
          'data: {"choices":[{"message":{"content":"</Slide>"}}],"usage":{"prompt_tokens":10,"completion_tokens":4}}\n',
          "data: [DONE]",
        ]),
        (u) => usage.push(u),
      ),
    );
    expect(out).toEqual(["<Slide>", "漢", "/", "</Slide>"]);
    expect(usage).toEqual([{ inputTokens: 10, outputTokens: 4 }]);
  });

  it("reads an event left without a final newline, and usage without completion tokens", async () => {
    const usage: unknown[] = [];
    expect(
      await collect(
        readWorkersAiStream(
          byteStream(['data: {"response":"tail","usage":{"prompt_tokens":3}}']),
          (u) => usage.push(u),
        ),
      ),
    ).toEqual(["tail"]);
    expect(usage).toEqual([{ inputTokens: 3, outputTokens: 0 }]);
    // Usage is only read when a callback asks for it, and never without prompt_tokens
    expect(
      await collect(readWorkersAiStream(byteStream(['data: {"response":"x","usage":{}}\n']))),
    ).toEqual(["x"]);
  });

  it("calls the binding with the prompt, a token cap and the caller's signal", async () => {
    const calls: unknown[][] = [];
    const ai: AiRunner = {
      async run(...args) {
        calls.push(args);
        return byteStream(['data: {"response":"<Slide />"}\n']);
      },
    };
    const signal = new AbortController().signal;
    const provider = createWorkersAiProvider(ai, "@cf/test/model");
    expect(provider).toMatchObject({ id: "workers-ai", model: "@cf/test/model" });
    expect(await collect(provider.streamSlideEdit({ ...REQUEST, signal }))).toEqual(["<Slide />"]);
    expect(calls).toEqual([
      [
        "@cf/test/model",
        {
          messages: [
            { role: "system", content: "SYS" },
            { role: "user", content: "USER" },
          ],
          stream: true,
          max_tokens: 123,
          temperature: 0.2,
        },
        { signal, tags: ["quick-edit"] },
      ],
    ]);
  });

  it("takes a whole result from a model that does not stream", async () => {
    const usage: unknown[] = [];
    const ai: AiRunner = {
      async run() {
        return {
          choices: [{ message: { content: "<Slide>all</Slide>" } }],
          usage: { prompt_tokens: 7, completion_tokens: 2 },
        };
      },
    };
    const provider = createWorkersAiProvider(ai, "m");
    expect(
      await collect(provider.streamSlideEdit({ ...REQUEST, onUsage: (u) => usage.push(u) })),
    ).toEqual(["<Slide>all</Slide>"]);
    expect(usage).toEqual([{ inputTokens: 7, outputTokens: 2 }]);
    const odd = createWorkersAiProvider({ run: async () => null }, "m");
    expect(await collect(odd.streamSlideEdit(REQUEST))).toEqual([""]);
    const legacy = createWorkersAiProvider({ run: async () => ({ response: "r" }) }, "m");
    expect(await collect(legacy.streamSlideEdit(REQUEST))).toEqual(["r"]);
    const bare = createWorkersAiProvider({ run: async () => ({ choices: [{}] }) }, "m");
    expect(await collect(bare.streamSlideEdit(REQUEST))).toEqual([""]);
  });

  it("defaults to a model the Workers Free plan serves", () => {
    expect(DEFAULT_WORKERS_AI_MODEL).toBe("@cf/google/gemma-4-26b-a4b-it");
    expect(DEFAULT_GEMINI_MODEL).toBe("gemini-4-neon");
  });
});

describe("Gemini provider", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("streams the reply text with the prompt as system instruction and a low thinking level", async () => {
    const seen: unknown[] = [];
    const keys: string[] = [];
    const usage: unknown[] = [];
    const models: GeminiModels = {
      generateContentStream: (async (params: unknown) => {
        seen.push(params);
        return (async function* () {
          yield { text: "<Slide>", usageMetadata: undefined };
          yield { text: undefined, usageMetadata: { promptTokenCount: 9 } };
          yield {
            text: "</Slide>",
            usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 5 },
          };
        })();
      }) as unknown as GeminiModels["generateContentStream"],
    };
    const signal = new AbortController().signal;
    const provider = createGeminiProvider("key-1", "gemini-x", async (key) => {
      keys.push(key);
      return models;
    });
    expect(provider).toMatchObject({ id: "gemini", model: "gemini-x" });
    expect(
      await collect(
        provider.streamSlideEdit({ ...REQUEST, signal, onUsage: (u) => usage.push(u) }),
      ),
    ).toEqual(["<Slide>", "</Slide>"]);
    expect(keys).toEqual(["key-1"]);
    expect(seen).toEqual([
      {
        model: "gemini-x",
        contents: "USER",
        config: {
          systemInstruction: "SYS",
          maxOutputTokens: 123,
          thinkingConfig: { thinkingLevel: "LOW" },
          abortSignal: signal,
        },
      },
    ]);
    expect(usage).toEqual([
      { inputTokens: 9, outputTokens: 0 },
      { inputTokens: 9, outputTokens: 5 },
    ]);
    // Without a callback the usage is simply not reported
    expect(await collect(provider.streamSlideEdit(REQUEST))).toEqual(["<Slide>", "</Slide>"]);
  });

  it("drives the official SDK's web build over fetch, with the key in a header", async () => {
    const requests: Request[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(new Request(input, init));
      const event = (text: string) =>
        `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] } }] })}\r\n\r\n`;
      return new Response(byteStream([event("<Slide>"), event("SDK</Slide>")]), {
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    const provider = createGeminiProvider("secret-key", "gemini-4-neon");
    expect((await collect(provider.streamSlideEdit(REQUEST))).join("")).toBe("<Slide>SDK</Slide>");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toContain("models/gemini-4-neon:streamGenerateContent");
    expect(requests[0]!.headers.get("x-goog-api-key")).toBe("secret-key");
    const body = (await requests[0]!.json()) as {
      systemInstruction: unknown;
      generationConfig: { maxOutputTokens: number; thinkingConfig: unknown };
    };
    expect(body.generationConfig).toMatchObject({
      maxOutputTokens: 123,
      thinkingConfig: { thinkingLevel: "LOW" },
    });
    expect(JSON.stringify(body.systemInstruction)).toContain("SYS");
    expect(typeof (await loadGeminiModels("k")).generateContentStream).toBe("function");
  });
});

/** An Anthropic Messages stream with `text` in one delta, ending with `stopReason`. */
function anthropicSse(text: string, stopReason = "end_turn"): Response {
  const event = (type: string, data: Record<string, unknown>) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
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
          usage: { input_tokens: 11, output_tokens: 0 },
        },
      }),
      event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      event("content_block_delta", { index: 0, delta: { type: "text_delta", text } }),
      event("content_block_stop", { index: 0 }),
      event("message_delta", {
        delta: {
          stop_reason: stopReason,
          ...(stopReason === "refusal"
            ? { stop_details: { type: "refusal", category: "cyber", explanation: null } }
            : {}),
        },
        usage: { output_tokens: 7 },
      }),
      event("message_stop", {}),
    ].join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

describe("Claude provider", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("calls the Claude API only through the federated credential binding", async () => {
    const viaBinding: Request[] = [];
    vi.stubGlobal("fetch", () => {
      throw new Error("the global fetch must not be used");
    });
    const credential = {
      async fetch(input: RequestInfo | URL, init?: RequestInit) {
        viaBinding.push(new Request(input, init));
        return anthropicSse("<Slide>Claude</Slide>");
      },
    };
    const usage: unknown[] = [];
    const provider = createClaudeProvider(credential, DEFAULT_CLAUDE_MODEL);
    expect(provider).toMatchObject({ id: "claude", model: "claude-sonnet-5-5" });
    expect(
      (await collect(provider.streamSlideEdit({ ...REQUEST, onUsage: (u) => usage.push(u) }))).join(
        "",
      ),
    ).toBe("<Slide>Claude</Slide>");
    expect(viaBinding).toHaveLength(1);
    const req = viaBinding[0]!;
    expect(req.url).toBe("https://api.anthropic.com/v1/messages");
    // Only a placeholder, which the binding strips: no real key exists in the Worker
    expect(req.headers.get("authorization")).toBe("Bearer binding");
    expect(req.headers.get("x-api-key")).toBeNull();
    expect(req.headers.get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
    expect(await req.json()).toMatchObject({
      model: "claude-sonnet-5-5",
      max_tokens: 123,
      system: "SYS",
      messages: [{ role: "user", content: "USER" }],
      output_config: { effort: "low" },
      fallbacks: "default",
      stream: true,
    });
    expect(usage).toEqual([{ inputTokens: 11, outputTokens: 7 }]);
  });

  it("fails the edit when Claude (and its fallback) declines it", async () => {
    const provider = createClaudeProvider(
      { fetch: async () => anthropicSse("", "refusal") },
      "claude-sonnet-5-5",
    );
    await expect(collect(provider.streamSlideEdit(REQUEST))).rejects.toThrow(
      "Claude declined the edit (cyber)",
    );
  });
});

const SLIDES = [
  '<Slide layout="cover"><Heading level={1}>表紙</Heading></Slide>',
  "<Slide><Heading>課題</Heading><List><Item>遅い</Item></List></Slide>",
  "<Slide><Paragraph>見出しなし</Paragraph></Slide>",
];
const DECK = `<Deck title="発表">\n${SLIDES.join("\n")}\n</Deck>`;

const RULES = [
  "- You make small, precise edits to a presentation written in the JSX below.",
  "- Change only what the instruction asks for and keep everything else exactly as written.",
  "- Write slide text in the language the deck already uses (usually Japanese).",
  "- Keep each slide readable on a 1920x1080 canvas: one <Heading>, at most 3-4 short <Item>s or one table, code block or comparison.",
  "- Reply with JSX only: no explanation, no Markdown and no code fences.",
];

describe("quick edit prompts", () => {
  const slides = parseSlideDeck(DECK).slides;

  it("asks for the targeted slides with the deck's outline as context", () => {
    const prompt = buildSlideEditPrompt({
      slides,
      targets: [1],
      sources: [SLIDES[1]!],
      instruction: "要点を増やして",
      layoutIssues: [],
    });
    expect(prompt.system).toBe(
      [
        ...RULES,
        "- You are given some slides of a deck. Reply with those slides edited, as <Slide> elements, and nothing else: no <Deck> and no other slides.",
        "- Keep each slide's layout and path props unless the instruction asks to change them.",
      ].join("\n") + `\n\n${formatSlideJsxContract()}`,
    );
    expect(prompt.system).toContain("<Slide> — allowed props: layout (string), path (string)");
    expect(prompt.user).toBe(
      `## Deck outline (for context; do not reproduce it)\n1. 表紙\n2. 課題  <- edit\n3. Slide 3\n\n## Slides to edit\n### Slide 2\n${SLIDES[1]}\n\n## Instruction\n要点を増やして\n\nReply with the edited <Slide> element. If the instruction asks to split it, reply with up to 4 <Slide> elements in order.`,
    );
    expect(prompt.maxOutputTokens).toBe(4096);
  });

  it("asks for one slide per target, and passes on measured layout problems", () => {
    const prompt = buildSlideEditPrompt({
      slides,
      targets: [0, 2],
      sources: ["S0", "S2"],
      instruction: "直して",
      layoutIssues: [
        { slideIndex: 0, kind: "clip_bottom", message: "下が 40px はみ出し" },
        { slideIndex: 2, kind: "small_text", message: "24px の文字" },
      ],
    });
    expect(prompt.user).toBe(
      "## Deck outline (for context; do not reproduce it)\n1. 表紙  <- edit\n2. 課題\n3. Slide 3  <- edit\n\n## Slides to edit\n### Slide 1\nS0\n\n### Slide 3\nS2\n\n## Layout problems the browser measured\n- Slide 1 (clip_bottom): 下が 40px はみ出し\n- Slide 3 (small_text): 24px の文字\n\n## Instruction\n直して\n\nReply with exactly 2 edited <Slide> elements, one for each slide above, in the same order.",
    );
  });

  it("asks for the whole deck in deck scope", () => {
    const prompt = buildDeckEditPrompt({ jsx: DECK, instruction: "全体を短く", layoutIssues: [] });
    expect(prompt).toEqual({
      system:
        [
          ...RULES,
          "- You are given a whole deck. Reply with the complete edited <Deck>, keeping its title and theme unless the instruction asks to change them.",
        ].join("\n") + `\n\n${formatSlideJsxContract()}`,
      user: `## Deck\n${DECK}\n\n## Instruction\n全体を短く\n\nReply with the complete edited <Deck> element.`,
      maxOutputTokens: 16_384,
    });
    expect(
      buildDeckEditPrompt({
        jsx: "D",
        instruction: "i",
        layoutIssues: [{ slideIndex: 1, kind: "clip_right", message: "m" }],
      }).user,
    ).toBe(
      "## Deck\nD\n\n## Layout problems the browser measured\n- Slide 2 (clip_right): m\n\n## Instruction\ni\n\nReply with the complete edited <Deck> element.",
    );
  });
});

/** A provider that answers with `reply` and records what it was asked. */
function fakeProvider(reply: string | (() => AsyncIterable<string>)) {
  const requests: SlideEditRequest[] = [];
  const provider: FastPathProvider = {
    id: "workers-ai",
    model: "@cf/test/m",
    streamSlideEdit(request) {
      requests.push(request);
      if (typeof reply !== "string") return reply();
      return (async function* () {
        yield reply.slice(0, 5);
        yield reply.slice(5);
      })();
    },
  };
  return { provider, requests };
}

const clock = () => {
  let t = 1000;
  return () => (t += 1500) - 1500;
};

describe("quickEditTargets", () => {
  it("picks the measured slides, else the viewed one", () => {
    expect(quickEditTargets({ slideIndex: 2, slideCount: 9 })).toEqual([2]);
    expect(quickEditTargets({ slideIndex: 2, slideCount: 9, layoutIssues: [] })).toEqual([2]);
    const issue = (slideIndex: number) => ({
      slideIndex,
      kind: "clip_bottom" as const,
      message: "",
    });
    expect(
      quickEditTargets({
        slideIndex: 0,
        slideCount: 9,
        layoutIssues: [issue(7), issue(3), issue(7), issue(10), issue(1), issue(5)],
      }),
    ).toEqual([1, 3, 5, 7]);
    expect(MAX_TARGET_SLIDES).toBe(4);
  });
});

describe("runQuickEdit", () => {
  it("rewrites the viewed slide and summarises what it did", async () => {
    const { provider, requests } = fakeProvider(
      "<Slide><Heading>課題</Heading><List><Item>速い</Item></List></Slide>",
    );
    const res = await runQuickEdit(
      provider,
      { jsx: DECK, instruction: "速くして", viewContext: { slideIndex: 1, slideCount: 3 } },
      { now: clock() },
    );
    expect(res).toEqual({
      ok: true,
      jsx: DECK.replace("遅い", "速い"),
      changed: true,
      scope: "slide",
      targets: [1],
      summary: "⚡ クイック修正: スライド 2 を修正しました — Workers AI @cf/test/m・1.5 秒",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.user).toContain(`### Slide 2\n${SLIDES[1]}`);
    expect(requests[0]!.user).toContain("## Instruction\n速くして");
    expect(requests[0]!.maxOutputTokens).toBe(4096);
    expect(requests[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  it("fixes the slides with layout problems, and reports a change in slide count", async () => {
    const { provider, requests } = fakeProvider(
      "<Slide><Heading>A</Heading></Slide><Slide><Heading>B</Heading></Slide>",
    );
    const res = await runQuickEdit(
      { ...provider, id: "gemini", model: "gemini-x" },
      {
        jsx: DECK,
        instruction: "はみ出しを直して",
        viewContext: {
          slideIndex: 0,
          slideCount: 3,
          layoutIssues: [{ slideIndex: 2, kind: "clip_bottom", message: "下がはみ出し" }],
        },
      },
      { now: clock() },
    );
    expect(res).toMatchObject({
      ok: true,
      scope: "slide",
      targets: [2],
      summary:
        "⚡ クイック修正: スライド 3 を修正しました（3 枚 → 4 枚） — Gemini gemini-x・1.5 秒",
    });
    expect(requests[0]!.user).toContain("- Slide 3 (clip_bottom): 下がはみ出し");
  });

  it("names every target", async () => {
    const { provider } = fakeProvider(
      "<Slide><Heading>A</Heading></Slide><Slide><Heading>C</Heading></Slide>",
    );
    const issue = (slideIndex: number) => ({
      slideIndex,
      kind: "small_text" as const,
      message: "m",
    });
    const res = await runQuickEdit(
      provider,
      {
        jsx: DECK,
        instruction: "x",
        viewContext: { slideIndex: 1, slideCount: 3, layoutIssues: [issue(2), issue(0)] },
      },
      { now: clock() },
    );
    expect(res).toMatchObject({ ok: true, targets: [0, 2] });
    expect(res.ok ? res.summary : "").toContain("スライド 1・3 を修正しました —");
  });

  it("rewrites the whole deck only when asked", async () => {
    const next = `<Deck title="発表">${SLIDES[0]}</Deck>`;
    for (const viewContext of [{ slideIndex: 1, slideCount: 3 }, undefined]) {
      const { provider, requests } = fakeProvider(next);
      const res = await runQuickEdit(
        provider,
        { jsx: DECK, instruction: "1 枚に", scope: "deck", viewContext },
        { now: clock() },
      );
      expect(res).toEqual({
        ok: true,
        jsx: next,
        changed: true,
        scope: "deck",
        targets: [],
        summary:
          "⚡ クイック修正: デッキ全体を修正しました（3 枚 → 1 枚） — Workers AI @cf/test/m・1.5 秒",
      });
      expect(requests[0]!.user.startsWith(`## Deck\n${DECK}`)).toBe(true);
      expect(requests[0]!.maxOutputTokens).toBe(16_384);
    }
  });

  it("never widens a slide edit to the whole deck on its own", async () => {
    const { provider, requests } = fakeProvider("<Deck><Slide>x</Slide></Deck>");
    for (const scope of ["slide" as const, undefined]) {
      expect(await runQuickEdit(provider, { jsx: DECK, instruction: "x", scope })).toEqual({
        ok: false,
        error: "no_slide_in_view",
        detail: "a slide-scope edit needs the slide in view (viewContext)",
      });
    }
    // A <Slide> tag inside a string: the slides cannot be told apart in the source
    const jsx =
      '<Deck><Slide><Code>{"</Slide>"}</Code></Slide><Slide><Heading>B</Heading></Slide></Deck>';
    expect(
      await runQuickEdit(provider, {
        jsx,
        instruction: "x",
        viewContext: { slideIndex: 1, slideCount: 2 },
      }),
    ).toEqual({
      ok: false,
      error: "locate_failed",
      detail:
        "the deck's slides could not be told apart in its source; edit the whole deck instead",
    });
    expect(requests).toEqual([]);
  });

  it("refuses without calling the model when there is nothing to edit", async () => {
    const { provider, requests } = fakeProvider("<Slide />");
    expect(await runQuickEdit(provider, { jsx: "", instruction: "x" })).toEqual({
      ok: false,
      error: "no_deck",
      detail: "there is no slide to edit yet",
    });
    expect(
      await runQuickEdit(provider, {
        jsx: DECK,
        instruction: "x",
        viewContext: { slideIndex: 3, slideCount: 4 },
      }),
    ).toEqual({
      ok: false,
      error: "slide_out_of_range",
      detail: "slide 4 is not in the 3-slide deck",
    });
    expect(
      await runQuickEdit(provider, {
        jsx: DECK,
        instruction: "x",
        viewContext: {
          slideIndex: 0,
          slideCount: 3,
          layoutIssues: [
            { slideIndex: 1, kind: "clip_bottom", message: "" },
            { slideIndex: 5, kind: "clip_bottom", message: "" },
          ],
        },
      }),
    ).toMatchObject({ error: "slide_out_of_range", detail: "slide 6 is not in the 3-slide deck" });
    expect(requests).toEqual([]);
  });

  it("reports a reply that is not a valid edit, and one that changes nothing", async () => {
    const bad = fakeProvider("<Slide><div>x</div></Slide>");
    expect(
      await runQuickEdit(bad.provider, {
        jsx: DECK,
        instruction: "x",
        viewContext: { slideIndex: 0, slideCount: 3 },
      }),
    ).toMatchObject({ ok: false, error: "invalid_output" });
    const same = fakeProvider(SLIDES[0]!);
    expect(
      await runQuickEdit(same.provider, {
        jsx: DECK,
        instruction: "x",
        viewContext: { slideIndex: 0, slideCount: 3 },
      }),
    ).toMatchObject({ ok: true, changed: false, jsx: DECK });
  });

  it("reports a failed or slow model", async () => {
    const failing = fakeProvider(() =>
      (async function* () {
        yield "<Slide>";
        throw new Error("upstream 500");
      })(),
    );
    expect(
      await runQuickEdit(failing.provider, { jsx: DECK, instruction: "x", scope: "deck" }),
    ).toEqual({
      ok: false,
      error: "provider_failed",
      detail: "upstream 500",
    });
    const odd = fakeProvider(() =>
      (async function* () {
        yield "";
        throw "quota";
      })(),
    );
    expect(
      await runQuickEdit(odd.provider, { jsx: DECK, instruction: "x", scope: "deck" }),
    ).toEqual({
      ok: false,
      error: "provider_failed",
      detail: "quota",
    });
    let aborted = false;
    const slow = fakeProvider(() => ({
      [Symbol.asyncIterator]: () => ({
        async next(): Promise<IteratorResult<string>> {
          const signal = slow.requests[0]!.signal!;
          await new Promise((resolve) => signal.addEventListener("abort", resolve));
          aborted = true;
          throw signal.reason;
        },
      }),
    }));
    expect(
      await runQuickEdit(
        slow.provider,
        { jsx: DECK, instruction: "x", scope: "deck" },
        { timeoutMs: 20 },
      ),
    ).toMatchObject({ ok: false, error: "provider_timeout" });
    expect(aborted).toBe(true);
  });
});

describe("withCurrentDeck", () => {
  it("hands the next run the current deck ahead of the instruction, saying why", () => {
    expect(withCurrentDeck("続けて", "<Deck />", "edited")).toBe(
      "[Deck changed outside this session] The slide deck changed after your last checkpoint. This is the current deck; revise it, not the one you last wrote:\n\n```jsx\n<Deck />\n```\n\n続けて",
    );
    expect(withCurrentDeck("続けて", "<Deck />", "unrestored")).toBe(
      "[Session not restored] Your earlier session in this conversation could not be restored, so you do not remember it. This is the deck as it stands; revise it:\n\n```jsx\n<Deck />\n```\n\n続けて",
    );
  });

  it("says the deck changed when it is too large to include", () => {
    const deck = `<Deck>${"x".repeat(500)}</Deck>`;
    const fits = withCurrentDeck("p", deck, "edited");
    expect(withCurrentDeck("p", deck, "edited", fits.length)).toBe(fits);
    expect(withCurrentDeck("p", deck, "edited", fits.length - 1)).toBe(
      "[Deck changed outside this session] The slide deck changed after your last checkpoint. It is too large to include here (513 characters), so the deck you last wrote is out of date: before revising it, tell the user so and write the complete deck afresh from their instructions.\n\np",
    );
    expect(withCurrentDeck("p", deck, "unrestored", 600)).toBe(
      "[Session not restored] Your earlier session in this conversation could not be restored, so you do not remember it. It is too large to include here (513 characters), so you cannot see it: tell the user so and write the complete deck afresh from their instructions.\n\np",
    );
    expect(RUN_INSTRUCTION_MAX_CHARS).toBe(32 * 1024);
    const big = "x".repeat(RUN_INSTRUCTION_MAX_CHARS);
    expect(withCurrentDeck("p", big, "edited")).toContain(`(${big.length} characters)`);
    expect(withCurrentDeck("p", "x".repeat(32_000), "edited")).toContain("```jsx\n");
  });

  it("always fits the instruction into the run's first input", () => {
    const deck = `<Deck>${"x".repeat(1000)}</Deck>`;
    const noted = withCurrentDeck("p", deck, "edited", 600);
    expect(noted.startsWith("[Deck changed outside this session]")).toBe(true);
    expect(noted).not.toContain("xxx");
    expect(withCurrentDeck("p", deck, "edited", noted.length)).toBe(noted);
    // An instruction that leaves no room even for the note goes alone
    expect(withCurrentDeck("p", deck, "edited", noted.length - 1)).toBe("p");
    const longest = "y".repeat(RUN_INSTRUCTION_MAX_CHARS);
    expect(withCurrentDeck(longest, "<Deck />", "edited")).toBe(longest);
  });
});
