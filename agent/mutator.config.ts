import { defineConfig } from "@mizchi/mutator";

export default defineConfig({
  include: [
    "runner/redact.ts",
    // Session checkpoint capture, archive and transfer (host side of the runner)
    "runner/session-checkpoint.ts",
    "src/slides/fence-splitter.ts",
    "src/slides/export-html.ts",
    "src/worker/export-viewer.ts",
    "src/worker/auth.ts",
    // Run lifecycle and the Worker surface (session-do.ts / worker/index.ts import
    // cloudflare:workers and cannot load under Vitest; they only delegate).
    "src/session/conversation-do.ts",
    "src/session/storage.ts",
    "src/worker/orpc.ts",
    "src/worker/app.ts",
    "src/slides/measure-slide.ts",
    "src/ui/useConversationSocket.ts",
    "src/ui/rpc-errors.ts",
    // Quick edits (Worker-side fast path)
    "src/slides/deck-edit.ts",
    "src/worker/fast-path/providers.ts",
    "src/worker/fast-path/prompt.ts",
    "src/worker/fast-path/quick-edit.ts",
    "src/worker/fast-path/deck-sync.ts",
  ],
  vitestConfig: "vitest.mutator.config.ts",
  concurrency: 2,
  reporters: ["text", "json"],
  reportDir: ".mutator/report",
  typecheck: "auto",
  thresholds: {
    high: 80,
    low: 60,
    break: 75,
  },
});
