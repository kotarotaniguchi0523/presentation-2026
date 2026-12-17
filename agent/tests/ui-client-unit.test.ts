import { describe, expect, it } from "vite-plus/test";
import { parseCompareSearch, parseConversationSearch } from "../src/ui/search-schemas";
import {
  createVoiceInputController,
  type MoonshineRuntimeAdapter,
} from "../src/ui/voice-moonshine";

describe("Phase C TDD: TanStack Router Valibot search schemas & Moonshine voice controller", () => {
  it("validates and normalizes conversation & compare URL search params via Valibot", () => {
    expect(parseConversationSearch({ tab: "preview", slide: "3" })).toEqual({
      tab: "preview",
      slide: 3,
    });
    expect(parseConversationSearch({ tab: "invalid", slide: "-1" })).toEqual({
      tab: "chat",
      slide: 0,
    });
    expect(parseConversationSearch({})).toEqual({
      tab: "chat",
      slide: 0,
    });

    expect(parseCompareSearch({ left: "12", right: "15" })).toEqual({
      left: 12,
      right: 15,
    });
    expect(parseCompareSearch({ left: "abc", right: 0 })).toEqual({
      left: undefined,
      right: undefined,
    });
  });

  it("streams Japanese Moonshine WASM partial/final transcripts into the draft without auto-sending", async () => {
    const events: string[] = [];
    const appended: string[] = [];
    let capturedOptions: Record<string, unknown> | undefined;

    let emitProgress: ((f: number) => void) | undefined;
    let emitText: ((t: string) => void) | undefined;
    let emitLine: ((line: { text: string }) => void) | undefined;

    const fakeRuntime: MoonshineRuntimeAdapter = {
      isCrossOriginIsolated: () => true,
      async startSession(opts, callbacks) {
        capturedOptions = opts as unknown as Record<string, unknown>;
        emitProgress = (f) => callbacks.onProgress(f);
        emitText = (t) => callbacks.onPartial(t);
        emitLine = (l) => callbacks.onFinalLine(l);
        callbacks.onProgress(0.5);
        callbacks.onProgress(1);
        return {
          async stop() {
            events.push("stopped");
          },
          close() {
            events.push("closed");
          },
        };
      },
    };

    const controller = createVoiceInputController({
      runtime: fakeRuntime,
      onStateChange(st) {
        events.push(`${st.status}:${st.partial}`);
      },
      onCommitText(text) {
        appended.push(text);
      },
    });

    await controller.start();
    expect(capturedOptions).toEqual({
      language: "ja",
      maxTokensPerSecond: "13.0",
    });

    emitProgress?.(1);
    emitText?.("次のスライドを");
    expect(controller.getState().partial).toBe("次のスライドを");
    expect(appended).toEqual([]);

    emitLine?.({ text: "次のスライドを比較表にして" });
    expect(appended).toEqual(["次のスライドを比較表にして"]);
    expect(controller.getState().partial).toBe("");

    await controller.stop();
    expect(controller.getState().status).toBe("idle");
    expect(events).toContain("stopped");
    expect(events).toContain("closed");
  });

  it("reports a clear error when Cross-Origin Isolation is unavailable for Moonshine WASM pthreads", async () => {
    const controller = createVoiceInputController({
      runtime: {
        isCrossOriginIsolated: () => false,
        async startSession() {
          throw new Error("should not run");
        },
      },
      onStateChange() {},
      onCommitText() {},
    });

    await controller.start();
    expect(controller.getState().status).toBe("error");
    expect(controller.getState().error).toContain("Cross-Origin");
  });

  it("closes a late-resolving Moonshine session if stop() is called while loading", async () => {
    const lifecycle: string[] = [];
    let resolveSession!: (h: { stop(): Promise<void>; close(): void }) => void;

    const controller = createVoiceInputController({
      runtime: {
        isCrossOriginIsolated: () => true,
        startSession() {
          return new Promise((resolve) => {
            resolveSession = resolve;
          });
        },
      },
      onStateChange() {},
      onCommitText() {},
    });

    const startPromise = controller.start();
    expect(controller.getState().status).toBe("loading");

    await controller.stop();
    expect(controller.getState().status).toBe("idle");

    resolveSession({
      async stop() {
        lifecycle.push("stopped");
      },
      close() {
        lifecycle.push("closed");
      },
    });
    await startPromise;

    expect(controller.getState().status).toBe("idle");
    expect(lifecycle).toEqual(["stopped", "closed"]);
  });
});

import { formatPromptWithContext } from "../runner/pi-bridge";
import { contrastRatio, parseCssColor } from "../src/slides/measure-slide";
import { describeRpcError, unstoppedRunsOf } from "../src/ui/rpc-errors";

describe("Browser-side suraido.js layout measurement & Pi feedback", () => {
  it("computes WCAG contrast ratios accurately for light and dark pairs", () => {
    const black = parseCssColor("rgb(0, 0, 0)");
    const white = parseCssColor("rgb(255, 255, 255)");
    const lightGray = parseCssColor("rgb(200, 200, 200)");
    expect(black).not.toBeNull();
    expect(white).not.toBeNull();
    expect(lightGray).not.toBeNull();

    expect(contrastRatio(black!, white!)).toBeCloseTo(21, 1);
    expect(contrastRatio(lightGray!, white!)).toBeLessThan(4.5);
  });

  /** Within 1.5 of an 8-bit channel value: tolerance for 5-digit OKLab reference values. */
  function expectRgb(
    color: { r: number; g: number; b: number } | null,
    rgb: [number, number, number],
  ) {
    expect(color).not.toBeNull();
    const [r, g, b] = rgb;
    for (const [got, want] of [
      [color!.r, r],
      [color!.g, g],
      [color!.b, b],
    ] as const) {
      expect(Math.abs(got - want)).toBeLessThan(1.5);
    }
  }

  it("parses rgb()/rgba() in comma and space syntax, with numeric or percentage alpha", () => {
    expect(parseCssColor("rgba(10, 20, 30, 0.5)")).toEqual({ r: 10, g: 20, b: 30, a: 0.5 });
    expect(parseCssColor("rgb(10, 20, 30)")).toEqual({ r: 10, g: 20, b: 30, a: 1 });
    expect(parseCssColor("rgb(10 20 30 / 25%)")).toEqual({ r: 10, g: 20, b: 30, a: 0.25 });
    expect(parseCssColor("rgb(10 20 30 / 0.5)")).toEqual({ r: 10, g: 20, b: 30, a: 0.5 });
    expect(parseCssColor("rgb(100% 50% 0%)")).toEqual({ r: 255, g: 127.5, b: 0, a: 1 });
    // Stray whitespace anywhere is tolerated
    expect(parseCssColor("  rgb(1,  2 , 3 / 50% )  ")).toEqual({ r: 1, g: 2, b: 3, a: 0.5 });
    expect(parseCssColor("rgb(1 2 3 )")).toEqual({ r: 1, g: 2, b: 3, a: 1 });
    expect(parseCssColor("RGB(1, 2, 3)")).toEqual({ r: 1, g: 2, b: 3, a: 1 });
  });

  it("parses color(srgb …) with numbers or percentages", () => {
    expect(parseCssColor("color(srgb 1 0.5 0 / 0.8)")).toEqual({ r: 255, g: 127.5, b: 0, a: 0.8 });
    expect(parseCssColor("color(srgb 0 0 1)")).toEqual({ r: 0, g: 0, b: 255, a: 1 });
    expect(parseCssColor("color(srgb 100% 0% 50%)")).toEqual({ r: 255, g: 0, b: 127.5, a: 1 });
  });

  it("converts oklab()/oklch() — what color-mix(in oklab, …) computes to — to sRGB", () => {
    // Reference values from CSS Color 4 for the sRGB primaries, plus a hand-computed mid grey:
    // L=0.5 → linear 0.125 → sRGB 1.055·0.125^(1/2.4) − 0.055 = 0.3885 → 99.07
    expectRgb(parseCssColor("oklab(1 0 0)"), [255, 255, 255]);
    expectRgb(parseCssColor("oklab(0.5 0 0)"), [99.07, 99.07, 99.07]);
    expectRgb(parseCssColor("oklab(50% 0 0)"), [99.07, 99.07, 99.07]);
    expectRgb(parseCssColor("oklab(0.62796 0.22486 0.12585)"), [255, 0, 0]);
    expectRgb(parseCssColor("oklab(0.86644 -0.23389 0.1795)"), [0, 255, 0]);
    expectRgb(parseCssColor("oklab(0.45201 -0.03246 -0.31153)"), [0, 0, 255]);
    // a/b percentages are relative to 0.4
    expectRgb(parseCssColor("oklab(62.796% 56.215% 31.4625%)"), [255, 0, 0]);
    expect(parseCssColor("oklab(0 0 0 / 0.08)")).toMatchObject({ a: 0.08 });

    expectRgb(parseCssColor("oklch(0.62796 0.25768 29.2339)"), [255, 0, 0]);
    expectRgb(parseCssColor("oklch(0.86644 0.29483 142.4953)"), [0, 255, 0]);
    expectRgb(parseCssColor("oklch(0.45201 0.31321 264.052)"), [0, 0, 255]);
    expect(parseCssColor("oklch(0 0 0 / 0.08)")).toMatchObject({ r: 0, g: 0, b: 0, a: 0.08 });
  });

  it("rejects anything it cannot read instead of guessing", () => {
    for (const raw of [
      "transparent",
      "color(display-p3 1 0 0)",
      "xrgb(1, 2, 3)",
      "rgb(1, 2, 3)x",
      "rgb(1 2)",
      "rgb(1 2 3 4 5)",
      "rgb(1 2 3 4 / 0.5)",
      "oklab(1 0 0 0.5)",
      "rgb(1 2 x)",
      "rgb(a b c)",
      "rgb(1 2 3 / x)",
    ]) {
      expect(parseCssColor(raw), raw).toBeNull();
    }
  });

  it("formats browser-measured layoutIssues into the Pi follow-up prompt without Playwright", () => {
    const prompt = formatPromptWithContext("はみ出しを直して", {
      slideIndex: 1,
      slideCount: 3,
      layoutIssues: [
        {
          slideIndex: 1,
          kind: "clip_bottom",
          message: "Slide content overflows bottom by 120px (1920x1080 canvas)",
        },
        {
          slideIndex: 1,
          kind: "small_text",
          message: '<p> font-size 22px < 30px ("細かすぎる注釈")',
        },
      ],
    });

    expect(prompt).toContain("[Viewer context: slide 2 of 3]");
    expect(prompt).toContain("[Browser layout measurement (fix these visual issues):]");
    expect(prompt).toContain("Slide 2 (clip_bottom): Slide content overflows bottom by 120px");
    expect(prompt).toContain("Slide 2 (small_text):");
    expect(prompt).toContain("はみ出しを直して");
  });
});

describe("RPC error wording on the page", () => {
  const rpcError = (data: unknown) => Object.assign(new Error("server text"), { data });

  it("explains the server's known failures in Japanese and falls back to the message", () => {
    expect(describeRpcError(rpcError({ error: "github_cancel_failed", runId: 7 }), "x")).toBe(
      "GitHub が Run #7 の停止を確認できませんでした。もう一度お試しください。",
    );
    expect(describeRpcError(rpcError({ error: "attach_failed" }), "x")).toBe(
      "Run を会話に接続できませんでした。もう一度お試しください。",
    );
    expect(describeRpcError(rpcError({ error: "dispatch_withdrawn" }), "x")).toBe(
      "この Run の起動は取り消されました。",
    );
    expect(describeRpcError(rpcError({ error: "run_already_active" }), "x")).toBe(
      "この会話ではまだ Run が動いています。終わるのを待つか「Run停止」で止めてから、もう一度送信してください。",
    );
    expect(describeRpcError(rpcError({ error: "duplicate_dispatch" }), "x")).toBe(
      "この指示は既に送信されています。",
    );
    // Quick edits: the deck is left as it was in every case
    expect(describeRpcError(rpcError({ error: "gemini_not_configured" }), "x")).toBe(
      "Gemini は設定されていません（Worker のシークレット GEMINI_API_KEY が必要です）。",
    );
    expect(describeRpcError(rpcError({ error: "claude_not_configured" }), "x")).toBe(
      "Claude は設定されていません（Worker に Anthropic の federated credential が必要です）。",
    );
    expect(describeRpcError(rpcError({ error: "workers_ai_unavailable" }), "x")).toBe(
      "この Worker では Workers AI を使えません。継続実行を使ってください。",
    );
    expect(describeRpcError(rpcError({ error: "no_deck" }), "x")).toBe(
      "まだスライドがありません。最初のデッキは継続実行で作ってください。",
    );
    expect(describeRpcError(rpcError({ error: "slide_out_of_range" }), "x")).toBe(
      "表示中のスライドがデッキにありません。プレビューの更新を待ってもう一度お試しください。",
    );
    expect(describeRpcError(rpcError({ error: "invalid_output" }), "x")).toBe(
      "モデルの出力が有効なスライドになりませんでした。スライドは変更していません。指示を変えるか継続実行をお試しください。",
    );
    expect(describeRpcError(rpcError({ error: "no_slide_in_view" }), "x")).toBe(
      "表示中のスライドが分からないため、スライド単位で修正できません。",
    );
    expect(describeRpcError(rpcError({ error: "locate_failed" }), "x")).toBe(
      "デッキの中でスライドの位置を特定できませんでした（文字列の中に <Slide> があるなど）。「デッキ全体」を選んで再実行してください。スライドは変更していません。",
    );
    expect(describeRpcError(rpcError({ error: "verify_failed" }), "x")).toBe(
      "修正結果の検証に失敗したため、スライドは変更していません。もう一度お試しください。",
    );
    expect(describeRpcError(rpcError({ error: "provider_failed" }), "x")).toBe(
      "モデルの呼び出しに失敗しました。スライドは変更していません。",
    );
    expect(describeRpcError(rpcError({ error: "provider_timeout" }), "x")).toBe(
      "モデルの応答が時間内に終わりませんでした。スライドは変更していません。",
    );
    // Only the table's own entries count, not what every object inherits
    expect(describeRpcError(rpcError({ error: "toString" }), "x")).toBe("server text");
    expect(describeRpcError(rpcError({ error: 42 }), "x")).toBe("server text");
    expect(describeRpcError(rpcError({ error: "not_initialized" }), "x")).toBe("server text");
    expect(describeRpcError("not an error", "fallback")).toBe("fallback");
  });

  it("reads the runs an error says were left running, ignoring anything malformed", () => {
    expect(unstoppedRunsOf(rpcError({ unstoppedRunIds: [1, "2", 3] }))).toEqual([1, 3]);
    expect(unstoppedRunsOf(rpcError({ unstoppedRunIds: "1" }))).toEqual([]);
    expect(unstoppedRunsOf(rpcError(undefined))).toEqual([]);
    expect(unstoppedRunsOf(null)).toEqual([]);
  });
});
