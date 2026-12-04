type VoiceStatus = "idle" | "loading" | "listening" | "error";

export interface VoiceInputState {
  status: VoiceStatus;
  progress: number;
  partial: string;
  error: string | null;
}

interface MoonshineSessionHandle {
  stop(): Promise<void>;
  close(): void;
}

export interface MoonshineRuntimeAdapter {
  isCrossOriginIsolated(): boolean;
  startSession(
    options: { language: "ja"; maxTokensPerSecond: string },
    callbacks: {
      onProgress(fraction: number): void;
      onPartial(text: string): void;
      onFinalLine(line: { text: string }): void;
      onError(err: unknown): void;
    },
  ): Promise<MoonshineSessionHandle>;
}

const defaultBrowserRuntime: MoonshineRuntimeAdapter = {
  isCrossOriginIsolated() {
    return typeof globalThis.crossOriginIsolated === "boolean" && globalThis.crossOriginIsolated;
  },
  async startSession(options, callbacks) {
    const { MicTranscriber, ModelArch, Transcriber } = await import("@moonshine-ai/moonshine-wasm");
    const transcriber = await Transcriber.load({
      language: options.language,
      modelArch: ModelArch.TinyStreaming,
      options: { max_tokens_per_second: options.maxTokensPerSecond },
    });

    const mic = new MicTranscriber()
      .useTranscriber(transcriber)
      .onProgress((fraction) => callbacks.onProgress(fraction))
      .onText((partial) => callbacks.onPartial(partial))
      .onLine((line) => callbacks.onFinalLine({ text: line.text }))
      .onError((err) => callbacks.onError(err));

    await mic.load();
    await mic.start();
    return {
      stop: () => mic.stop(),
      close: () => {
        mic.close();
      },
    };
  },
};

export interface VoiceInputController {
  getState(): VoiceInputState;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Browser-side Japanese streaming voice input powered by `@moonshine-ai/moonshine-wasm` (Spec §12.1).
 * Commits recognized segments into the draft input ONLY; never auto-submits prompts.
 */
export function createVoiceInputController(options: {
  runtime?: MoonshineRuntimeAdapter;
  onStateChange(state: VoiceInputState): void;
  onCommitText(text: string): void;
}): VoiceInputController {
  const runtime = options.runtime ?? defaultBrowserRuntime;
  let session: MoonshineSessionHandle | null = null;
  let state: VoiceInputState = {
    status: "idle",
    progress: 0,
    partial: "",
    error: null,
  };

  let generation = 0;

  const emit = (patch: Partial<VoiceInputState>) => {
    state = { ...state, ...patch };
    options.onStateChange(state);
  };

  return {
    getState() {
      return state;
    },
    async start() {
      if (state.status === "loading" || state.status === "listening") return;
      if (!runtime.isCrossOriginIsolated()) {
        emit({
          status: "error",
          error:
            "Cross-Origin Isolation (COOP/COEP) が有効でないため Moonshine WASM 音声認識を開始できません。",
        });
        return;
      }

      const myGen = ++generation;
      emit({ status: "loading", progress: 0, partial: "", error: null });
      try {
        const started = await runtime.startSession(
          { language: "ja", maxTokensPerSecond: "13.0" },
          {
            onProgress(fraction) {
              if (generation !== myGen) return;
              emit({ progress: Math.max(0, Math.min(1, fraction)) });
            },
            onPartial(text) {
              if (generation !== myGen) return;
              emit({ partial: text });
            },
            onFinalLine(line) {
              if (generation !== myGen) return;
              const cleaned = line.text.trim();
              if (cleaned) {
                options.onCommitText(cleaned);
              }
              emit({ partial: "" });
            },
            onError(err) {
              if (generation !== myGen) return;
              emit({
                status: "error",
                error: err instanceof Error ? err.message : String(err),
              });
            },
          },
        );
        if (generation !== myGen) {
          try {
            await started.stop();
          } finally {
            started.close();
          }
          return;
        }
        session = started;
        emit({ status: "listening", progress: 1 });
      } catch (err) {
        if (generation !== myGen) return;
        emit({
          status: "error",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
    async stop() {
      generation += 1;
      const current = session;
      session = null;
      if (current) {
        try {
          await current.stop();
        } finally {
          current.close();
        }
      }
      emit({ status: "idle", partial: "" });
    },
  };
}
