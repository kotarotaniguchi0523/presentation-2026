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

import { formatPromptWithContext } from "../runner/claude-bridge";
import { contrastRatio, parseCssColor } from "../src/slides/measure-slide";

describe("Browser-side suraido.js layout measurement & Claude Code feedback", () => {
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

  it("parses the color forms getComputedStyle returns, including color-mix(in oklab) results", () => {
    expect(parseCssColor("rgba(10, 20, 30, 0.5)")).toEqual({ r: 10, g: 20, b: 30, a: 0.5 });
    expect(parseCssColor("rgb(10 20 30 / 25%)")).toEqual({ r: 10, g: 20, b: 30, a: 0.25 });
    expect(parseCssColor("color(srgb 1 0.5 0 / 0.8)")).toEqual({ r: 255, g: 127.5, b: 0, a: 0.8 });

    const white = parseCssColor("oklab(1 0 0)")!;
    expect(white.r).toBeCloseTo(255, 0);
    expect(white.g).toBeCloseTo(255, 0);
    expect(white.b).toBeCloseTo(255, 0);
    const black = parseCssColor("oklch(0 0 0 / 0.08)")!;
    expect(black).toMatchObject({ r: 0, g: 0, b: 0, a: 0.08 });
    // oklab(0.628 0.2249 0.1258) is sRGB red
    const red = parseCssColor("oklab(0.62796 0.22486 0.12585)")!;
    expect(red.r).toBeCloseTo(255, -1);
    expect(red.g).toBeLessThan(3);
    expect(red.b).toBeLessThan(3);

    expect(parseCssColor("transparent")).toBeNull();
    expect(parseCssColor("color(display-p3 1 0 0)")).toBeNull();
  });

  it("formats browser-measured layoutIssues into the Claude Code follow-up prompt without Playwright", () => {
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
