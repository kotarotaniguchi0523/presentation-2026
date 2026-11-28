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
